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
  type EcosystemFederationLinkRow,
  PrismaEcosystemFederationLinkRepository,
} from "@/lib/prod/batch08-repositories";

export const F37_FEATURE_CODE = "R06-F37";
export const F37_EVENT_TYPE = "com.vitatalent.r06.cross_org_federated_sharing_data_marketplace.v1";
export const F37_EVENT_SOURCE = "/api/v2/prod/federated-sharing";
const F37_GENESIS_CHECKSUM = "0".repeat(64);
const F37_NEGOTIATION_SLA_MS = 50;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const FEDERATION_CAPABILITIES = [
  "dossier:read.anonymized",
  "rubric:benchmark.read",
  "cohort:aggregate.export",
  "credential:verify.zk",
  "marketplace:listing.publish",
] as const;

export const CreateFederationLinkSchema = z.object({
  partnerOrgId: z
    .string()
    .trim()
    .min(3)
    .max(96)
    .regex(/^[a-z0-9._-]+$/i, "partnerOrgId must be alphanumeric with ._-"),
  offeredCapabilities: z.array(z.enum(FEDERATION_CAPABILITIES)).min(1).max(10),
  requestedCapabilities: z.array(z.enum(FEDERATION_CAPABILITIES)).min(1).max(10),
  ttlHours: z.number().int().min(1).max(720).default(24),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchFederationLinkSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["NEGOTIATED", "ACTIVE", "REVOKED", "DEGRADED_READONLY"]).optional(),
});

export type CreateFederationLinkInput = z.infer<typeof CreateFederationLinkSchema>;

export interface FederationHandshakeResult {
  readonly partnerOrgId: string;
  readonly negotiatedCapabilities: readonly string[];
  readonly negotiatedCapCount: number;
  readonly ttlHours: number;
  readonly handshakeDigestSha256: string;
  readonly handshakeSignatureHex: string;
  readonly negotiationLatencyMs: number;
  readonly negotiationSlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F37HandlerDeps {
  readonly repo?: FeatureStateRepository<
    EcosystemFederationLinkRow,
    { readonly partnerOrgId: string; readonly negotiatedCapCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly federationKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function getFederationKey(override?: Uint8Array): Uint8Array {
  return override ?? deriveKey("prod-federation-handshake-hmac");
}

/**
 * Signs a cross-org capability negotiation handshake using HKDF-isolated HMAC-SHA256.
 */
export function signFederationHandshake(
  tenantId: string,
  partnerOrgId: string,
  negotiatedCapabilities: readonly string[],
  ttlHours: number,
  keyOverride?: Uint8Array,
): string {
  const sorted = Array.from(new Set(negotiatedCapabilities)).sort().join(",");
  const canonical = `${tenantId}|${partnerOrgId}|${sorted}|${ttlHours}`;
  return createHmac("sha256", getFederationKey(keyOverride)).update(canonical, "utf8").digest("hex");
}

/**
 * Verifies a cross-org capability negotiation signature in constant time (`timingSafeEqual`).
 */
export function verifyFederationHandshake(
  tenantId: string,
  partnerOrgId: string,
  negotiatedCapabilities: readonly string[],
  ttlHours: number,
  providedHex: string,
  keyOverride?: Uint8Array,
): boolean {
  const expectedHex = signFederationHandshake(
    tenantId,
    partnerOrgId,
    negotiatedCapabilities,
    ttlHours,
    keyOverride,
  );
  const actualBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function negotiateFederationHandshake(
  tenantId: string,
  input: CreateFederationLinkInput,
  degraded: boolean,
  federationKey?: Uint8Array,
): FederationHandshakeResult {
  const start = performance.now();
  const offeredSet = new Set(input.offeredCapabilities);
  const intersected = Array.from(
    new Set(input.requestedCapabilities.filter((c) => offeredSet.has(c))),
  ).sort();
  // In degraded mode, restrict negotiated set to read-only capabilities only.
  const negotiatedCapabilities = degraded
    ? intersected.filter((c) => c.includes(".read") || c.includes(":read"))
    : intersected;
  const ttlHours = degraded ? Math.min(input.ttlHours, 1) : input.ttlHours;
  const handshakeDigestSha256 = sha256Hex(
    `${tenantId}:${input.partnerOrgId}:${negotiatedCapabilities.join(",")}:${ttlHours}`,
  );
  const handshakeSignatureHex = signFederationHandshake(
    tenantId,
    input.partnerOrgId,
    negotiatedCapabilities,
    ttlHours,
    federationKey,
  );
  const negotiationLatencyMs = Number((performance.now() - start).toFixed(3));

  return {
    partnerOrgId: input.partnerOrgId,
    negotiatedCapabilities,
    negotiatedCapCount: negotiatedCapabilities.length,
    ttlHours,
    handshakeDigestSha256,
    handshakeSignatureHex,
    negotiationLatencyMs,
    negotiationSlaMet: negotiationLatencyMs < F37_NEGOTIATION_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F37HandlerDeps) {
  return deps?.repo ?? new PrismaEcosystemFederationLinkRepository();
}

function getLedger(deps?: F37HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F37HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: EcosystemFederationLinkRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    partnerOrgId: row.partnerOrgId,
    negotiatedCapCount: row.negotiatedCapCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF37List(
  request: Request,
  deps?: F37HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F37_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F37_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF37Create(
  request: Request,
  deps?: F37HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for federation handshake" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateFederationLinkSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid federation handshake payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted federation link cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F37_EVENT_TYPE, F37_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = negotiateFederationHandshake(
    auth.principal.tenantId,
    parsed.data,
    degraded,
    deps?.federationKey,
  );
  const status = degraded ? "DEGRADED_READONLY" : "NEGOTIATED";
  const auditChecksum = computeChainedAuditChecksum(
    F37_GENESIS_CHECKSUM,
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
    partnerOrgId: parsed.data.partnerOrgId,
    negotiatedCapCount: result.negotiatedCapCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F37_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.negotiatedCapCount),
  });

  const event = buildCloudEvent(F37_EVENT_TYPE, F37_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF37Get(
  request: Request,
  id: string,
  deps?: F37HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Federation link not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF37Patch(
  request: Request,
  id: string,
  deps?: F37HandlerDeps,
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

  const parsed = PatchFederationLinkSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid federation link patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Federation link not found" } }, 404);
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
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F37_EVENT_TYPE, F37_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF37Delete(
  request: Request,
  id: string,
  deps?: F37HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Federation link not found" } }, 404);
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

export async function handleF37Stream(
  request: Request,
  id: string,
  deps?: F37HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Federation link not found" } }, 404);
  }

  const event = buildCloudEvent(F37_EVENT_TYPE, F37_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
