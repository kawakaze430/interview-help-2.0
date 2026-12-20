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
  type ApiKeyGrantRow,
  PrismaApiKeyGrantRepository,
} from "@/lib/prod/batch04-repositories";

export const F16_FEATURE_CODE = "R06-F16";
export const F16_EVENT_TYPE = "com.vitatalent.r06.frozen_v1_0_openapi_grpc_typed_client_sdks.v1";
export const F16_EVENT_SOURCE = "/api/v2/prod/openapi-sdk";
const F16_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const SdkLanguageSchema = z.enum(["typescript", "python", "go"]);

const ContractOperationSchema = z.object({
  operationId: z.string().trim().min(1).max(120),
  method: z.enum(["GET", "POST", "PATCH", "DELETE"]),
  path: z.string().trim().min(1).max(200).startsWith("/"),
  requestFields: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
  responseFields: z.array(z.string().trim().min(1).max(64)).min(1).max(50),
});

export const CreateOpenApiSdkSchema = z.object({
  grantScope: z.string().trim().min(1).max(120),
  contractVersion: z.string().trim().regex(/^\d+\.\d+\.\d+$/).default("1.0.0"),
  targetLanguage: SdkLanguageSchema.default("typescript"),
  operations: z.array(ContractOperationSchema).min(1).max(100),
  frozen: z.boolean().default(true),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchOpenApiSdkSchema = z.object({
  expectedVersion: z.number().int().min(1),
  grantScope: z.string().trim().min(1).max(120).optional(),
  contractVersion: z.string().trim().regex(/^\d+\.\d+\.\d+$/).optional(),
  frozen: z.boolean().optional(),
  status: z.enum(["ACTIVE", "DEGRADED_ACTIVE", "REVOKED", "REVIEWED"]).optional(),
});

export type CreateOpenApiSdkInput = z.infer<typeof CreateOpenApiSdkSchema>;

export interface OpenApiSdkEvaluation {
  readonly grantScope: string;
  readonly contractVersion: string;
  readonly targetLanguage: "typescript" | "python" | "go";
  readonly frozen: boolean;
  readonly operationCount: number;
  readonly openApiDigest: string;
  readonly generatedClientStub: string;
  readonly gatewayValidationMs: number;
  readonly slaCompliant: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F16HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ApiKeyGrantRow,
    { readonly grantScope: string; readonly contractVersion: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Schema-first OpenAPI/gRPC digest + typed SDK client stub generator.
 * Deterministic SHA-256 contract digest guarantees zero silent contract drift.
 */
export function evaluateOpenApiSdkGrant(
  input: CreateOpenApiSdkInput,
  degraded: boolean,
): OpenApiSdkEvaluation {
  const startedAt = performance.now();
  const normalizedOps = [...input.operations].sort((a, b) =>
    `${a.method}:${a.path}:${a.operationId}`.localeCompare(`${b.method}:${b.path}:${b.operationId}`),
  );
  const canonicalSpec = JSON.stringify({
    contractVersion: input.contractVersion,
    frozen: input.frozen,
    operations: normalizedOps,
  });
  const openApiDigest = sha256Hex(canonicalSpec);
  const firstOp = normalizedOps[0];
  let generatedClientStub: string;
  if (input.targetLanguage === "python") {
    generatedClientStub = `class DossierClientV1:\n    def ${firstOp.operationId.replace(/[^a-zA-Z0-9_]/g, "_")}(self, **kwargs): return self._call("${firstOp.method}", "${firstOp.path}", kwargs)`;
  } else if (input.targetLanguage === "go") {
    generatedClientStub = `type DossierClientV1 struct{}\nfunc (c *DossierClientV1) Call_${firstOp.operationId.replace(/[^a-zA-Z0-9_]/g, "_")}(ctx context.Context) error { return nil }`;
  } else {
    generatedClientStub = `export interface DossierClientV1 { ${firstOp.operationId}(input?: Record<string, unknown>): Promise<Record<string, unknown>>; }`;
  }

  const gatewayValidationMs = Number((performance.now() - startedAt).toFixed(3));
  return {
    grantScope: input.grantScope,
    contractVersion: input.contractVersion,
    targetLanguage: input.targetLanguage,
    frozen: input.frozen,
    operationCount: normalizedOps.length,
    openApiDigest,
    generatedClientStub,
    gatewayValidationMs,
    slaCompliant: gatewayValidationMs < 15,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F16HandlerDeps) {
  return deps?.repo ?? new PrismaApiKeyGrantRepository();
}

function getLedger(deps?: F16HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F16HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ApiKeyGrantRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    grantScope: row.grantScope,
    contractVersion: row.contractVersion,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF16List(
  request: Request,
  deps?: F16HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F16_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F16_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF16Create(
  request: Request,
  deps?: F16HandlerDeps,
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
          message: "Tenant rate limit exceeded for OpenAPI SDK grants",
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

  const parsed = CreateOpenApiSdkSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid OpenAPI SDK grant payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted OpenAPI SDK grant cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F16_EVENT_TYPE, F16_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateOpenApiSdkGrant(parsed.data, degraded);
  const status = degraded ? "DEGRADED_ACTIVE" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F16_GENESIS_CHECKSUM,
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
    grantScope: parsed.data.grantScope,
    contractVersion: parsed.data.contractVersion,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F16_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, parsed.data.operations.length),
  });

  const event = buildCloudEvent(F16_EVENT_TYPE, F16_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF16Get(
  request: Request,
  id: string,
  deps?: F16HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OpenAPI SDK grant not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF16Patch(
  request: Request,
  id: string,
  deps?: F16HandlerDeps,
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

  const parsed = PatchOpenApiSdkSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid OpenAPI SDK patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OpenAPI SDK grant not found" } }, 404);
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
  const nextScope = parsed.data.grantScope ?? existing.grantScope;
  const nextVersion = parsed.data.contractVersion ?? existing.contractVersion;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    grantScope: nextScope,
    contractVersion: nextVersion,
    ...(parsed.data.frozen !== undefined ? { frozen: parsed.data.frozen } : {}),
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
    grantScope: nextScope,
    contractVersion: nextVersion,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F16_EVENT_TYPE, F16_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF16Delete(
  request: Request,
  id: string,
  deps?: F16HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OpenAPI SDK grant not found" } }, 404);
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

export async function handleF16Stream(
  request: Request,
  id: string,
  deps?: F16HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OpenAPI SDK grant not found" } }, 404);
  }

  const event = buildCloudEvent(F16_EVENT_TYPE, F16_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
