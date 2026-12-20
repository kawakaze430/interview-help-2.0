import "server-only";

import { randomUUID } from "node:crypto";

import type { Prisma } from "@/generated/prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  authenticateAndAuthorize,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import {
  buildCloudEvent,
  canonicalJson,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type CollabCrdtSnapshotRow,
  PrismaCollabCrdtSnapshotRepository,
} from "@/lib/prod/batch05-repositories";

export const F22_FEATURE_CODE = "R06-F22";
export const F22_CONTRACT_ID = "contracts.collab.yjs.ws.v1";
export const F22_EVENT_TYPE = "com.vitatalent.r06.r11_crdt_multiplayer_co_editing_presence.v1";
export const F22_EVENT_SOURCE = "/api/v2/prod/crdt-collab";
export const F22_MAX_CONCURRENT_EDITORS = 25;
export const F22_SLA_PROPAGATION_MS = 40;
const F22_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const CrdtDeltaSchema = z.object({
  editorId: z.string().trim().min(1).max(64),
  lamportClock: z.number().int().min(0).max(1_000_000_000),
  opKey: z.string().trim().min(1).max(128),
  opType: z.enum(["SET", "DELETE"]).default("SET"),
  value: z.string().max(4096).default(""),
});

const PresenceEntrySchema = z.object({
  editorId: z.string().trim().min(1).max(64),
  displayName: z.string().trim().min(1).max(120).optional(),
  cursorOffset: z.number().int().min(0).max(10_000_000),
  selectionLength: z.number().int().min(0).max(1_000_000).default(0),
  lamportClock: z.number().int().min(0).max(1_000_000_000).default(0),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).default("#2563eb"),
});

export const CreateCrdtCollabSchema = z.object({
  documentId: z.string().trim().min(1).max(128),
  baseLamportClock: z.number().int().min(0).max(1_000_000_000).default(0),
  baseStateVector: z.record(z.string().min(1).max(64), z.number().int().min(0)).default({}),
  baseFields: z.record(z.string().min(1).max(128), z.string().max(4096)).default({}),
  deltas: z.array(CrdtDeltaSchema).min(1).max(F22_MAX_CONCURRENT_EDITORS),
  presence: z.array(PresenceEntrySchema).max(F22_MAX_CONCURRENT_EDITORS).default([]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCrdtCollabSchema = z.object({
  expectedVersion: z.number().int().min(1),
  documentId: z.string().trim().min(1).max(128).optional(),
  lamportClock: z.number().int().min(0).max(1_000_000_000).optional(),
  status: z.enum(["ACTIVE", "DEGRADED_ACTIVE", "SYNCED", "FROZEN", "REVIEWED"]).optional(),
});

export type CreateCrdtCollabInput = z.infer<typeof CreateCrdtCollabSchema>;

export interface MergedPresenceEntry {
  readonly editorId: string;
  readonly displayName: string;
  readonly cursorOffset: number;
  readonly selectionLength: number;
  readonly lamportClock: number;
  readonly color: string;
}

export interface CrdtCollabEvaluation {
  readonly contractId: string;
  readonly documentId: string;
  readonly baseLamportClock: number;
  readonly mergedLamportClock: number;
  readonly stateVector: Record<string, number>;
  readonly mergedFields: Record<string, string>;
  readonly tombstones: readonly string[];
  readonly activePresence: readonly MergedPresenceEntry[];
  readonly editorCount: number;
  readonly deltaCount: number;
  readonly conflictCount: number;
  readonly stateDigest: string;
  readonly propagationMs: number;
  readonly slaTargetMs: number;
  readonly slaCompliant: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F22HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CollabCrdtSnapshotRow,
    { readonly documentId: string; readonly lamportClock: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Deterministic CRDT state-vector delta merger (OWN-06 contracts.collab.yjs.ws.v1).
 * Enforces Lamport clock monotonicity, conflict-free LWW/vector convergence across
 * up to 25 concurrent editors, presence roster ordering, and SHA-256 state digest.
 */
export function evaluateCrdtDeltaMerge(
  input: CreateCrdtCollabInput,
  degraded: boolean,
): CrdtCollabEvaluation {
  const startedAt = performance.now();

  const stateVector: Record<string, number> = {};
  for (const [editorId, clock] of Object.entries(input.baseStateVector)) {
    stateVector[editorId] = clock;
  }

  const mergedFields: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.baseFields)) {
    mergedFields[key] = value;
  }

  const sortedDeltas = [...input.deltas].sort((a, b) => {
    if (a.lamportClock !== b.lamportClock) return a.lamportClock - b.lamportClock;
    if (a.editorId !== b.editorId) return a.editorId.localeCompare(b.editorId);
    return a.opKey.localeCompare(b.opKey);
  });

  const editorsByKey = new Map<string, Set<string>>();
  const activeEditors = new Set<string>();
  const tombstones = new Set<string>();
  let maxClock = input.baseLamportClock;

  for (const delta of sortedDeltas) {
    activeEditors.add(delta.editorId);
    if (delta.lamportClock > maxClock) {
      maxClock = delta.lamportClock;
    }
    const prevEditorClock = stateVector[delta.editorId] ?? 0;
    if (delta.lamportClock >= prevEditorClock) {
      stateVector[delta.editorId] = delta.lamportClock;
    }

    const keyEditors = editorsByKey.get(delta.opKey) ?? new Set<string>();
    keyEditors.add(delta.editorId);
    editorsByKey.set(delta.opKey, keyEditors);

    if (delta.opType === "DELETE") {
      delete mergedFields[delta.opKey];
      tombstones.add(delta.opKey);
    } else {
      mergedFields[delta.opKey] = delta.value;
      tombstones.delete(delta.opKey);
    }
  }

  let conflictCount = 0;
  for (const keyEditors of editorsByKey.values()) {
    if (keyEditors.size > 1) {
      conflictCount += 1;
    }
  }

  const mergedLamportClock = maxClock + 1;

  const presenceMap = new Map<string, MergedPresenceEntry>();
  for (const entry of input.presence) {
    activeEditors.add(entry.editorId);
    const prev = presenceMap.get(entry.editorId);
    if (!prev || entry.lamportClock >= prev.lamportClock) {
      presenceMap.set(entry.editorId, {
        editorId: entry.editorId,
        displayName: entry.displayName ?? entry.editorId,
        cursorOffset: entry.cursorOffset,
        selectionLength: entry.selectionLength,
        lamportClock: entry.lamportClock,
        color: entry.color,
      });
    }
    const prevVectorClock = stateVector[entry.editorId] ?? 0;
    if (entry.lamportClock > prevVectorClock) {
      stateVector[entry.editorId] = entry.lamportClock;
    }
  }

  const activePresence = [...presenceMap.values()].sort((a, b) =>
    a.editorId.localeCompare(b.editorId),
  );
  const sortedStateVector: Record<string, number> = {};
  for (const key of Object.keys(stateVector).sort()) {
    sortedStateVector[key] = stateVector[key];
  }
  const sortedFields: Record<string, string> = {};
  for (const key of Object.keys(mergedFields).sort()) {
    sortedFields[key] = mergedFields[key];
  }
  const sortedTombstones = [...tombstones].sort();

  const stateDigest = sha256Hex(
    canonicalJson({
      contractId: F22_CONTRACT_ID,
      documentId: input.documentId,
      mergedLamportClock,
      stateVector: sortedStateVector,
      mergedFields: sortedFields,
      tombstones: sortedTombstones,
      activePresence,
    }),
  );

  const propagationMs = Number((performance.now() - startedAt).toFixed(3));
  return {
    contractId: F22_CONTRACT_ID,
    documentId: input.documentId,
    baseLamportClock: input.baseLamportClock,
    mergedLamportClock,
    stateVector: sortedStateVector,
    mergedFields: sortedFields,
    tombstones: sortedTombstones,
    activePresence,
    editorCount: activeEditors.size,
    deltaCount: sortedDeltas.length,
    conflictCount,
    stateDigest,
    propagationMs,
    slaTargetMs: F22_SLA_PROPAGATION_MS,
    slaCompliant: propagationMs < F22_SLA_PROPAGATION_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F22HandlerDeps) {
  return deps?.repo ?? new PrismaCollabCrdtSnapshotRepository();
}

function getLedger(deps?: F22HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F22HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CollabCrdtSnapshotRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    documentId: row.documentId,
    lamportClock: row.lamportClock,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF22List(
  request: Request,
  deps?: F22HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } },
      429,
    );
  }

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F22_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F22_FEATURE_CODE,
      contractId: F22_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF22Create(
  request: Request,
  deps?: F22HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Tenant rate limit exceeded for CRDT collab snapshots",
          retryable: true,
          degraded_fallback_used: false,
        },
      },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = CreateCrdtCollabSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid CRDT collab snapshot payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  if (parsed.data.targetTenantId && parsed.data.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Cross-tenant resource access denied" } },
      404,
    );
  }

  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() ||
    request.headers.get("x-idempotency-key")?.trim() ||
    randomUUID();
  const payloadHash = computePayloadHash(parsed.data);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        { error: { code: "NOT_FOUND", message: "Deleted CRDT collab snapshot cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F22_EVENT_TYPE, F22_EVENT_SOURCE, existing.id, serializeRow(existing));
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: Number((performance.now() - startMs).toFixed(2)),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = parsed.data.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  if (parsed.data.simulateDegraded) {
    resilience.recordFailure(auth.principal.tenantId);
  } else {
    resilience.recordSuccess(auth.principal.tenantId);
  }

  const result = evaluateCrdtDeltaMerge(parsed.data, degraded);
  const status = degraded ? "DEGRADED_ACTIVE" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F22_GENESIS_CHECKSUM,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps?.hmacKey,
  );

  const created = await repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    documentId: parsed.data.documentId,
    lamportClock: result.mergedLamportClock,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F22_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, parsed.data.deltas.length),
  });

  const event = buildCloudEvent(F22_EVENT_TYPE, F22_EVENT_SOURCE, created.id, serializeRow(created));
  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      event,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    201,
  );
}

export async function handleF22Get(
  request: Request,
  id: string,
  deps?: F22HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "CRDT collab snapshot not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF22Patch(
  request: Request,
  id: string,
  deps?: F22HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = PatchCrdtCollabSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid CRDT collab patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "CRDT collab snapshot not found" } },
      404,
    );
  }
  if (existing.version !== parsed.data.expectedVersion) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: `Expected version ${parsed.data.expectedVersion} does not match current version ${existing.version}`,
        },
      },
      409,
    );
  }

  const nextStatus = parsed.data.status ?? existing.status;
  const nextDocumentId = parsed.data.documentId ?? existing.documentId;
  const nextLamportClock =
    parsed.data.lamportClock !== undefined
      ? Math.max(existing.lamportClock, parsed.data.lamportClock)
      : existing.lamportClock + 1;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    documentId: nextDocumentId,
    lamportClock: nextLamportClock,
  };
  const nextHash = computePayloadHash(mergedPayload);
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    nextHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: nextHash,
    documentId: nextDocumentId,
    lamportClock: nextLamportClock,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(F22_EVENT_TYPE, F22_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF22Delete(
  request: Request,
  id: string,
  deps?: F22HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "CRDT collab snapshot not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF22Stream(
  request: Request,
  id: string,
  deps?: F22HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "CRDT collab snapshot not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F22_EVENT_TYPE, F22_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
