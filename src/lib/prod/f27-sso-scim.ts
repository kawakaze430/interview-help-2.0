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
  type EnterpriseScimSyncRow,
  PrismaEnterpriseScimSyncRepository,
} from "@/lib/prod/batch06-repositories";

export const F27_FEATURE_CODE = "R06-F27";
export const F27_OWNER = "OWN-19";
export const F27_CONTRACT = "contracts.auth.rebac.grpc.v1";
export const F27_EVENT_TYPE = "com.vitatalent.r06.sso_saml_oidc_scim_immutable_audit_log.v1";
export const F27_EVENT_SOURCE = "/api/v2/prod/sso-scim";
export const F27_PROPAGATION_SLA_MS = 50;
const F27_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const IdpProtocolSchema = z.enum(["SAML_2_0", "OIDC_1_0"]);

export const ScimRoleSchema = z.enum(["owner", "admin", "member", "viewer", "auditor"]);

export const ScimGroupMembershipSchema = z.object({
  groupId: z.string().trim().min(1).max(120),
  externalId: z.string().trim().min(1).max(128),
  email: z.string().trim().email().max(254),
  role: ScimRoleSchema,
});

export const CreateSsoScimSchema = z.object({
  idpProtocol: IdpProtocolSchema,
  issuerUri: z.string().trim().url().max(512),
  memberships: z.array(ScimGroupMembershipSchema).min(1).max(500),
  propagationLatencyMs: z.number().min(0).max(10_000).default(18),
  previousAuditChecksum: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchSsoScimSchema = z.object({
  expectedVersion: z.number().int().min(1),
  idpProtocol: IdpProtocolSchema.optional(),
  propagationLatencyMs: z.number().min(0).max(10_000).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "REVIEWED"]).optional(),
});

export type IdpProtocol = z.infer<typeof IdpProtocolSchema>;
export type CreateSsoScimInput = z.infer<typeof CreateSsoScimSchema>;

export interface ScimRebacSyncResult {
  readonly contract: typeof F27_CONTRACT;
  readonly owner: typeof F27_OWNER;
  readonly idpProtocol: IdpProtocol;
  readonly issuerUri: string;
  readonly rebacTuples: readonly string[];
  readonly syncedTupleCount: number;
  readonly duplicateMembershipsDropped: number;
  readonly propagationLatencyMs: number;
  readonly propagationSlaTargetMs: typeof F27_PROPAGATION_SLA_MS;
  readonly propagationSlaMet: boolean;
  readonly previousAuditChecksum: string;
  readonly auditChainDigest: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F27HandlerDeps {
  readonly repo?: FeatureStateRepository<
    EnterpriseScimSyncRow,
    { readonly idpProtocol: string; readonly syncedTupleCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Atomic SCIM group-to-R22-ReBAC tuple mapper (`SAML_2_0` / `OIDC_1_0`).
 * Generates deduplicated `tenant:<id>#<role>@user:<externalId>` tuples, computes
 * the SHA-256 immutable audit chain digest, and evaluates the < 50ms propagation SLA.
 */
export function evaluateScimRebacSync(
  tenantId: string,
  input: CreateSsoScimInput,
  degraded: boolean,
): ScimRebacSyncResult {
  const uniqueTuples = new Set<string>();
  for (const membership of input.memberships) {
    uniqueTuples.add(`tenant:${tenantId}#${membership.role}@user:${membership.externalId}`);
  }
  const rebacTuples = Array.from(uniqueTuples).sort();
  const syncedTupleCount = rebacTuples.length;
  const duplicateMembershipsDropped = Math.max(0, input.memberships.length - syncedTupleCount);

  const effectivePropagationMs = degraded
    ? Math.max(input.propagationLatencyMs, 42)
    : input.propagationLatencyMs;
  const previousAuditChecksum = input.previousAuditChecksum ?? F27_GENESIS_CHECKSUM;
  const auditChainDigest = sha256Hex(
    `${previousAuditChecksum}|${F27_CONTRACT}|${tenantId}|${input.idpProtocol}|${rebacTuples.join(",")}`,
  );

  return {
    contract: F27_CONTRACT,
    owner: F27_OWNER,
    idpProtocol: input.idpProtocol,
    issuerUri: input.issuerUri,
    rebacTuples,
    syncedTupleCount,
    duplicateMembershipsDropped,
    propagationLatencyMs: Number(effectivePropagationMs.toFixed(2)),
    propagationSlaTargetMs: F27_PROPAGATION_SLA_MS,
    propagationSlaMet: effectivePropagationMs < F27_PROPAGATION_SLA_MS,
    previousAuditChecksum,
    auditChainDigest,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F27HandlerDeps) {
  return deps?.repo ?? new PrismaEnterpriseScimSyncRepository();
}

function getLedger(deps?: F27HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F27HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: EnterpriseScimSyncRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    idpProtocol: row.idpProtocol,
    syncedTupleCount: row.syncedTupleCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF27List(
  request: Request,
  deps?: F27HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F27_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F27_FEATURE_CODE,
      owner: F27_OWNER,
      contract: F27_CONTRACT,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF27Create(
  request: Request,
  deps?: F27HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for SSO/SCIM syncs" } },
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

  const parsed = CreateSsoScimSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid SSO/SCIM sync payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted SSO/SCIM sync cannot be resurrected" } },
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
    const event = buildCloudEvent(
      F27_EVENT_TYPE,
      F27_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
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

  const result = evaluateScimRebacSync(auth.principal.tenantId, parsed.data, degraded);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    result.previousAuditChecksum,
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
    idpProtocol: parsed.data.idpProtocol,
    syncedTupleCount: result.syncedTupleCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F27_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F27_EVENT_TYPE,
    F27_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );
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

export async function handleF27Get(
  request: Request,
  id: string,
  deps?: F27HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "SSO/SCIM sync not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF27Patch(
  request: Request,
  id: string,
  deps?: F27HandlerDeps,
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

  const parsed = PatchSsoScimSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid SSO/SCIM patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "SSO/SCIM sync not found" } }, 404);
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
  const nextProtocol = parsed.data.idpProtocol ?? existing.idpProtocol;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    idpProtocol: nextProtocol,
    ...(parsed.data.propagationLatencyMs !== undefined
      ? { propagationLatencyMs: parsed.data.propagationLatencyMs }
      : {}),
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
    idpProtocol: nextProtocol,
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

  const event = buildCloudEvent(
    F27_EVENT_TYPE,
    F27_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF27Delete(
  request: Request,
  id: string,
  deps?: F27HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "SSO/SCIM sync not found" } }, 404);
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

export async function handleF27Stream(
  request: Request,
  id: string,
  deps?: F27HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "SSO/SCIM sync not found" } }, 404);
  }

  const event = buildCloudEvent(F27_EVENT_TYPE, F27_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
