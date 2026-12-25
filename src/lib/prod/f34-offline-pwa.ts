import "server-only";

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import type { Prisma } from "@/generated/prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  authenticateAndAuthorize,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import { deriveKey } from "@/lib/keys";
import {
  buildCloudEvent,
  canonicalJson,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  measureLatencyMs,
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type MobileSyncCursorRow,
  PrismaMobileSyncCursorRepository,
} from "@/lib/prod/batch07-repositories";

export const F34_FEATURE_CODE = "R06-F34";
export const F34_EVENT_TYPE = "com.vitatalent.r06.offline_first_responsive_pwa_push_alerts.v1";
export const F34_EVENT_SOURCE = "/api/v2/prod/offline-pwa";
export const F34_LIGHTHOUSE_PWA_SLA = 95;
export const F34_DEGRADED_LATENCY_SLA_MS = 500;
const F34_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const OfflineMutationSchema = z.object({
  mutationId: z.string().trim().min(1).max(128),
  entity: z.string().trim().min(1).max(64),
  operation: z.enum(["upsert", "delete", "ack_push"]),
  clientTimestampMs: z.number().int().min(0),
  payloadDigest: z.string().trim().min(8).max(128).optional(),
});

export const CreateOfflinePwaSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  storageEngine: z.enum(["indexeddb", "opfs"]).default("indexeddb"),
  previousCursor: z.number().int().min(0).default(0),
  mutations: z.array(OfflineMutationSchema).min(1).max(200),
  pushSubscriptionEndpoint: z.string().trim().url().optional(),
  pushTitle: z.string().trim().min(1).max(120).optional(),
  pushUrgency: z.enum(["very-low", "low", "normal", "high"]).default("normal"),
  lighthousePwaScore: z.number().min(0).max(100).default(98),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchOfflinePwaSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["SYNCED", "QUEUED", "DEGRADED_SYNCED", "SLA_DEGRADED", "FAILED"]).optional(),
  lighthousePwaScore: z.number().min(0).max(100).optional(),
  pendingMutations: z.number().int().min(0).max(10_000).optional(),
});

export type CreateOfflinePwaInput = z.infer<typeof CreateOfflinePwaSchema>;

export interface OfflinePwaSyncResult {
  readonly deviceId: string;
  readonly storageEngine: "indexeddb" | "opfs";
  readonly previousCursor: number;
  readonly nextCursor: number;
  readonly receivedMutationCount: number;
  readonly acceptedMutationCount: number;
  readonly deduplicatedCount: number;
  readonly duplicateMutationIds: readonly string[];
  readonly pendingMutations: number;
  readonly syncStateDigestSha256: string;
  readonly pushNotificationDigestSha256: string;
  readonly pushDispatched: boolean;
  readonly pushUrgency: "very-low" | "low" | "normal" | "high";
  readonly lighthousePwaScore: number;
  readonly lighthouseSlaMet: boolean;
  readonly syncLatencyMs: number;
  readonly latencySlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F34HandlerDeps {
  readonly repo?: FeatureStateRepository<
    MobileSyncCursorRow,
    { readonly deviceId: string; readonly pendingMutations: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly pushKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function getPushKey(override?: Uint8Array): Uint8Array {
  return override ?? deriveKey("prod-offline-pwa-push-hmac");
}

/**
 * Computes an HKDF-isolated HMAC-SHA256 digest for Web Push alert payloads.
 */
export function computePushNotificationDigest(
  tenantId: string,
  deviceId: string,
  nextCursor: number,
  pushTitle: string,
  pushUrgency: string,
  keyOverride?: Uint8Array,
): string {
  const canonical = `${tenantId}|${deviceId}|${nextCursor}|${pushTitle}|${pushUrgency}`;
  return createHmac("sha256", getPushKey(keyOverride)).update(canonical, "utf8").digest("hex");
}

/**
 * Verifies a Web Push notification digest in constant time (`timingSafeEqual`).
 */
export function verifyPushNotificationDigest(
  tenantId: string,
  deviceId: string,
  nextCursor: number,
  pushTitle: string,
  pushUrgency: string,
  providedHex: string,
  keyOverride?: Uint8Array,
): boolean {
  const expectedHex = computePushNotificationDigest(
    tenantId,
    deviceId,
    nextCursor,
    pushTitle,
    pushUrgency,
    keyOverride,
  );
  const actualBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Deterministically reconciles an IndexedDB/OPFS offline mutation queue:
 * - Deduplicates mutations by `mutationId`
 * - Orders accepted mutations by `(clientTimestampMs, mutationId)`
 * - Advances monotonic sync cursor
 * - Computes SHA-256 sync state digest and Web Push notification digest
 * - Validates Lighthouse PWA score >= 95 SLA
 */
export function reconcileOfflinePwaSync(
  tenantId: string,
  input: CreateOfflinePwaInput,
  degraded: boolean,
  pushKey?: Uint8Array,
): OfflinePwaSyncResult {
  const startMs = performance.now();
  const seen = new Set<string>();
  const duplicateMutationIds: string[] = [];
  const accepted = [];

  for (const mutation of input.mutations) {
    if (seen.has(mutation.mutationId)) {
      duplicateMutationIds.push(mutation.mutationId);
      continue;
    }
    seen.add(mutation.mutationId);
    accepted.push(mutation);
  }

  accepted.sort((a, b) => {
    if (a.clientTimestampMs !== b.clientTimestampMs) {
      return a.clientTimestampMs - b.clientTimestampMs;
    }
    return a.mutationId.localeCompare(b.mutationId);
  });

  const nextCursor = input.previousCursor + accepted.length;
  const syncStateDigestSha256 = sha256Hex(
    canonicalJson({
      tenantId,
      deviceId: input.deviceId,
      storageEngine: input.storageEngine,
      previousCursor: input.previousCursor,
      nextCursor,
      accepted,
    }),
  );

  const pushDispatched = Boolean(input.pushSubscriptionEndpoint) && !degraded;
  const effectivePushTitle = input.pushTitle ?? `Sync cursor ${nextCursor}`;
  const pushNotificationDigestSha256 = computePushNotificationDigest(
    tenantId,
    input.deviceId,
    nextCursor,
    effectivePushTitle,
    input.pushUrgency,
    pushKey,
  );

  const lighthouseSlaMet = input.lighthousePwaScore >= F34_LIGHTHOUSE_PWA_SLA;
  const syncLatencyMs = measureLatencyMs(startMs);
  const latencySlaMet = syncLatencyMs < F34_DEGRADED_LATENCY_SLA_MS;

  return {
    deviceId: input.deviceId,
    storageEngine: input.storageEngine,
    previousCursor: input.previousCursor,
    nextCursor,
    receivedMutationCount: input.mutations.length,
    acceptedMutationCount: accepted.length,
    deduplicatedCount: duplicateMutationIds.length,
    duplicateMutationIds,
    pendingMutations: degraded ? accepted.length : 0,
    syncStateDigestSha256,
    pushNotificationDigestSha256,
    pushDispatched,
    pushUrgency: input.pushUrgency,
    lighthousePwaScore: input.lighthousePwaScore,
    lighthouseSlaMet,
    syncLatencyMs,
    latencySlaMet,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F34HandlerDeps) {
  return deps?.repo ?? new PrismaMobileSyncCursorRepository();
}

function getLedger(deps?: F34HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F34HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: MobileSyncCursorRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    deviceId: row.deviceId,
    pendingMutations: row.pendingMutations,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF34List(
  request: Request,
  deps?: F34HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F34_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F34_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF34Create(
  request: Request,
  deps?: F34HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for offline PWA sync" } },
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

  const parsed = CreateOfflinePwaSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid offline PWA sync payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted offline sync cursor cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already used with a different payload",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(F34_EVENT_TYPE, F34_EVENT_SOURCE, existing.id, serializeRow(existing));
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: measureLatencyMs(startMs),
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

  const result = reconcileOfflinePwaSync(
    auth.principal.tenantId,
    parsed.data,
    degraded,
    deps?.pushKey,
  );
  const status = degraded
    ? "DEGRADED_SYNCED"
    : result.lighthouseSlaMet
      ? "SYNCED"
      : "SLA_DEGRADED";
  const auditChecksum = computeChainedAuditChecksum(
    F34_GENESIS_CHECKSUM,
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
    deviceId: parsed.data.deviceId,
    pendingMutations: result.pendingMutations,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F34_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: result.acceptedMutationCount,
  });

  const event = buildCloudEvent(F34_EVENT_TYPE, F34_EVENT_SOURCE, created.id, serializeRow(created));
  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      event,
      latencyMs: measureLatencyMs(startMs),
    },
    201,
  );
}

export async function handleF34Get(
  request: Request,
  id: string,
  deps?: F34HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Offline sync cursor not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF34Patch(
  request: Request,
  id: string,
  deps?: F34HandlerDeps,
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

  const parsed = PatchOfflinePwaSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid offline PWA patch payload",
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
      { error: { code: "NOT_FOUND", message: "Offline sync cursor not found" } },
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
  const nextPending = parsed.data.pendingMutations ?? existing.pendingMutations;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    ...(parsed.data.lighthousePwaScore !== undefined
      ? { lighthousePwaScore: parsed.data.lighthousePwaScore }
      : {}),
  };
  const existingResult = existing.resultJson as Record<string, unknown>;
  const nextResult =
    parsed.data.lighthousePwaScore !== undefined
      ? {
          ...existingResult,
          lighthousePwaScore: parsed.data.lighthousePwaScore,
          lighthouseSlaMet: parsed.data.lighthousePwaScore >= F34_LIGHTHOUSE_PWA_SLA,
        }
      : existingResult;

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
    pendingMutations: nextPending,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: nextResult as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(F34_EVENT_TYPE, F34_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF34Delete(
  request: Request,
  id: string,
  deps?: F34HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Offline sync cursor not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF34Stream(
  request: Request,
  id: string,
  deps?: F34HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Offline sync cursor not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F34_EVENT_TYPE, F34_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
