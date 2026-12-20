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
  type E2eeInterviewVaultRow,
  PrismaE2eeInterviewVaultRepository,
} from "@/lib/prod/batch15-repositories";

export const F74_FEATURE_CODE = "R06-F74";
export const F74_EVENT_TYPE = "com.vitatalent.r06.e2ee_interview_vault_zero_retention_purge.v1";
export const F74_EVENT_SOURCE = "/api/v2/prod/e2ee-interview-vault";
const F74_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const HEX_OR_B64_RE = /^[A-Za-z0-9+/=_-]+$/;

export const CreateE2eeVaultSchema = z
  .object({
    vaultLabel: z.string().trim().min(2).max(120),
    cipherAlgorithm: z.literal("AES-256-GCM"),
    keyId: z.string().trim().min(8).max(128),
    ivBase64: z.string().trim().min(12).max(64).regex(HEX_OR_B64_RE),
    authTagBase64: z.string().trim().min(16).max(64).regex(HEX_OR_B64_RE),
    ciphertextBase64: z.string().trim().min(16).max(64_000).regex(HEX_OR_B64_RE),
    autoPurgePostHireDays: z.number().int().min(1).max(365).default(30),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const PatchE2eeVaultSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["SEALED", "SHREDDED", "DEGRADED_FALLBACK"]).optional(),
  triggerCryptoShred: z.boolean().default(false),
});

export type CreateE2eeVaultInput = z.infer<typeof CreateE2eeVaultSchema>;

export interface E2eeVaultResult {
  readonly vaultLabel: string;
  readonly cipherAlgorithm: "AES-256-GCM";
  readonly keyId: string;
  readonly plaintextStoredBytes: 0;
  readonly ciphertextSha256: string;
  readonly cryptoShredded: boolean;
  readonly shredCertificateSha256: string | null;
  readonly autoPurgePostHireDays: number;
  readonly degradedFallbackUsed: boolean;
}

export interface F74HandlerDeps {
  readonly repo?: FeatureStateRepository<
    E2eeInterviewVaultRow,
    { readonly plaintextStoredBytes: number; readonly cryptoShredded: boolean }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function sealE2eeVaultEnvelope(
  input: CreateE2eeVaultInput,
  degraded: boolean,
): E2eeVaultResult {
  const ciphertextSha256 = sha256Hex(
    `${input.cipherAlgorithm}|${input.keyId}|${input.ivBase64}|${input.authTagBase64}|${input.ciphertextBase64}`,
  );
  return {
    vaultLabel: input.vaultLabel,
    cipherAlgorithm: input.cipherAlgorithm,
    keyId: input.keyId,
    plaintextStoredBytes: 0,
    ciphertextSha256,
    cryptoShredded: false,
    shredCertificateSha256: null,
    autoPurgePostHireDays: input.autoPurgePostHireDays,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F74HandlerDeps) {
  return deps?.repo ?? new PrismaE2eeInterviewVaultRepository();
}

function getLedger(deps?: F74HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F74HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: E2eeInterviewVaultRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    plaintextStoredBytes: row.plaintextStoredBytes,
    cryptoShredded: row.cryptoShredded,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF74List(
  request: Request,
  deps?: F74HandlerDeps,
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

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F74_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F74_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF74Create(
  request: Request,
  deps?: F74HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for E2EE interview vault" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateE2eeVaultSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid E2EE vault envelope (only zero-plaintext AES-256-GCM envelopes allowed)",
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
        { error: { code: "NOT_FOUND", message: "Shredded E2EE vault cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F74_EVENT_TYPE, F74_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = sealE2eeVaultEnvelope(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "SEALED";
  const auditChecksum = computeChainedAuditChecksum(
    F74_GENESIS_CHECKSUM,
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
    plaintextStoredBytes: 0,
    cryptoShredded: false,
    payloadJson: {
      vaultLabel: parsed.data.vaultLabel,
      cipherAlgorithm: parsed.data.cipherAlgorithm,
      keyId: parsed.data.keyId,
      ciphertextSha256: result.ciphertextSha256,
    } as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F74_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F74_EVENT_TYPE, F74_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF74Get(
  request: Request,
  id: string,
  deps?: F74HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "E2EE vault not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF74Patch(
  request: Request,
  id: string,
  deps?: F74HandlerDeps,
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

  const parsed = PatchE2eeVaultSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid E2EE vault patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "E2EE vault not found" } }, 404);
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

  const shouldShred = parsed.data.triggerCryptoShred || parsed.data.status === "SHREDDED";
  const nextStatus = shouldShred ? "SHREDDED" : (parsed.data.status ?? existing.status);
  const prevResult = existing.resultJson as unknown as E2eeVaultResult;
  const nextResult: E2eeVaultResult = shouldShred
    ? {
        ...prevResult,
        cryptoShredded: true,
        shredCertificateSha256: sha256Hex(`SHRED|${existing.id}|${existing.auditChecksum}`),
      }
    : prevResult;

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
    cryptoShredded: shouldShred ? true : existing.cryptoShredded,
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: nextResult as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F74_EVENT_TYPE, F74_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF74Delete(
  request: Request,
  id: string,
  deps?: F74HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "E2EE vault not found" } }, 404);
  }

  return jsonNoStore(
    {
      id,
      status: "SHREDDED",
      cryptoShredded: true,
      usageRefunded: false,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF74Stream(
  request: Request,
  id: string,
  deps?: F74HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "E2EE vault not found" } }, 404);
  }

  const event = buildCloudEvent(F74_EVENT_TYPE, F74_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
