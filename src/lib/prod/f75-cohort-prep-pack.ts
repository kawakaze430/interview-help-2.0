import "server-only";

import { randomUUID, timingSafeEqual } from "node:crypto";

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
  type CohortPrepPackRow,
  PrismaCohortPrepPackRepository,
} from "@/lib/prod/batch15-repositories";

export const F75_FEATURE_CODE = "R06-F75";
export const F75_EVENT_TYPE = "com.vitatalent.r06.candidate_owned_cohort_prep_packs.v1";
export const F75_EVENT_SOURCE = "/api/v2/prod/cohort-prep-pack";
const F75_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

export const CreateCohortPrepPackSchema = z.object({
  institutionName: z.string().trim().min(2).max(160),
  packId: z.string().trim().min(2).max(120),
  packPrompts: z.array(z.string().trim().min(2).max(500)).min(1).max(50),
  packChecksumSha256: z.string().trim().regex(SHA256_HEX_REGEX).optional(),
  studentOwnedOnly: z.literal(true),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCohortPrepPackSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["IMPORTED_READ_ONLY", "SIGNATURE_INVALID", "DEGRADED_FALLBACK", "ARCHIVED"])
    .optional(),
});

export type CreateCohortPrepPackInput = z.infer<typeof CreateCohortPrepPackSchema>;

export interface CohortPrepPackResult {
  readonly institutionName: string;
  readonly packId: string;
  readonly promptCount: number;
  readonly packPrompts: readonly string[];
  readonly packChecksumSha256: string;
  readonly packSignatureValid: boolean;
  readonly signatureMode: "VERIFIED_CALLER_CHECKSUM" | "SERVER_COMPUTED_CHECKSUM" | "MISMATCH";
  readonly readOnly: true;
  readonly studentOwnedOnly: true;
  readonly ownerActorId: string;
  readonly adminReadBlocked: true;
  readonly degradedFallbackUsed: boolean;
}

export interface F75HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CohortPrepPackRow,
    { readonly packSignatureValid: boolean; readonly adminReadBlocked: boolean }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function safeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex.toLowerCase(), "utf8");
  const b = Buffer.from(bHex.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function computeCohortPackChecksum(
  institutionName: string,
  packId: string,
  packPrompts: readonly string[],
): string {
  return sha256Hex(
    canonicalJson({
      institutionName,
      packId,
      packPrompts: [...packPrompts],
    }),
  );
}

export function evaluateCohortPrepPack(
  input: CreateCohortPrepPackInput,
  ownerActorId: string,
  degraded: boolean,
): CohortPrepPackResult {
  const computedChecksum = computeCohortPackChecksum(
    input.institutionName,
    input.packId,
    input.packPrompts,
  );

  let packSignatureValid = true;
  let signatureMode: CohortPrepPackResult["signatureMode"] = "SERVER_COMPUTED_CHECKSUM";

  if (input.packChecksumSha256 !== undefined) {
    if (safeHexEqual(input.packChecksumSha256, computedChecksum)) {
      packSignatureValid = true;
      signatureMode = "VERIFIED_CALLER_CHECKSUM";
    } else {
      packSignatureValid = false;
      signatureMode = "MISMATCH";
    }
  }

  return {
    institutionName: input.institutionName,
    packId: input.packId,
    promptCount: input.packPrompts.length,
    packPrompts: [...input.packPrompts],
    packChecksumSha256: computedChecksum,
    packSignatureValid,
    signatureMode,
    readOnly: true,
    studentOwnedOnly: true,
    ownerActorId,
    adminReadBlocked: true,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F75HandlerDeps) {
  return deps?.repo ?? new PrismaCohortPrepPackRepository();
}

function getLedger(deps?: F75HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F75HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CohortPrepPackRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    ownerActorId: row.actorId,
    status: row.status,
    version: row.version,
    packSignatureValid: row.packSignatureValid,
    adminReadBlocked: row.adminReadBlocked,
    readOnly: true,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function studentOwnedDeniedResponse(): NextResponse {
  return jsonNoStore(
    {
      error: {
        code: "STUDENT_OWNED_DATA_DENIED",
        message: "Student-owned cohort prep packs and drill logs cannot be read or modified by another actor or admin.",
      },
    },
    403,
  );
}

export async function handleF75List(
  request: Request,
  deps?: F75HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [allItems, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F75_FEATURE_CODE),
  ]);

  const ownedItems = allItems.filter((row) => row.actorId === auth.principal.actorId);

  return jsonNoStore(
    {
      feature: F75_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      adminReadBlocked: true,
      usageUnitsTotal,
      items: ownedItems.map(serializeRow),
      count: ownedItems.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF75Create(
  request: Request,
  deps?: F75HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for cohort prep packs" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateCohortPrepPackSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid cohort prep pack payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted cohort prep pack cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    if (existing.actorId !== auth.principal.actorId) {
      return studentOwnedDeniedResponse();
    }
    const event = buildCloudEvent(F75_EVENT_TYPE, F75_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateCohortPrepPack(parsed.data, auth.principal.actorId, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.packSignatureValid
      ? "IMPORTED_READ_ONLY"
      : "SIGNATURE_INVALID";
  const auditChecksum = computeChainedAuditChecksum(
    F75_GENESIS_CHECKSUM,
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
    packSignatureValid: result.packSignatureValid,
    adminReadBlocked: true,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F75_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F75_EVENT_TYPE, F75_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF75Get(
  request: Request,
  id: string,
  deps?: F75HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Cohort prep pack not found" } }, 404);
  }
  if (row.actorId !== auth.principal.actorId) {
    return studentOwnedDeniedResponse();
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF75Patch(
  request: Request,
  id: string,
  deps?: F75HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = PatchCohortPrepPackSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid cohort prep pack patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Cohort prep pack not found" } }, 404);
  }
  if (existing.actorId !== auth.principal.actorId) {
    return studentOwnedDeniedResponse();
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
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    existing.payloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: existing.payloadHash,
    packSignatureValid: existing.packSignatureValid,
    adminReadBlocked: true,
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F75_EVENT_TYPE, F75_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF75Delete(
  request: Request,
  id: string,
  deps?: F75HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Cohort prep pack not found" } }, 404);
  }
  if (existing.actorId !== auth.principal.actorId) {
    return studentOwnedDeniedResponse();
  }

  const deleted = await repo.softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Cohort prep pack not found" } }, 404);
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

export async function handleF75Stream(
  request: Request,
  id: string,
  deps?: F75HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Cohort prep pack not found" } }, 404);
  }
  if (row.actorId !== auth.principal.actorId) {
    return studentOwnedDeniedResponse();
  }

  const event = buildCloudEvent(F75_EVENT_TYPE, F75_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
