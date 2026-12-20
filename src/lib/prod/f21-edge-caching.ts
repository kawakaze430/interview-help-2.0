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
  type PerfBenchmarkRunRow,
  PrismaPerfBenchmarkRunRepository,
} from "@/lib/prod/batch05-repositories";

export const F21_FEATURE_CODE = "R06-F21";
export const F21_EVENT_TYPE = "com.vitatalent.r06.edge_caching_streaming_latency_optimization.v1";
export const F21_EVENT_SOURCE = "/api/v2/prod/edge-caching";
const F21_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const CreateEdgeCachingSchema = z.object({
  cacheNamespace: z.string().trim().min(1).max(120),
  routePattern: z.string().trim().min(1).max(200).startsWith("/"),
  baselineP95Ms: z.number().min(1).max(60_000),
  optimizedP95Ms: z.number().min(0.1).max(60_000),
  concurrentRequests: z.number().int().min(1).max(10_000).default(100),
  uniqueCacheKeys: z.number().int().min(1).max(10_000).default(10),
  ttlSeconds: z.number().int().min(5).max(86_400).default(120),
  staleWhileRevalidateSeconds: z.number().int().min(0).max(86_400).default(60),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchEdgeCachingSchema = z.object({
  expectedVersion: z.number().int().min(1),
  cacheNamespace: z.string().trim().min(1).max(120).optional(),
  ttlSeconds: z.number().int().min(5).max(86_400).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "REVIEWED"]).optional(),
});

export type CreateEdgeCachingInput = z.infer<typeof CreateEdgeCachingSchema>;

export interface EdgeCachingBenchmarkResult {
  readonly cacheNamespace: string;
  readonly routePattern: string;
  readonly baselineP95Ms: number;
  readonly optimizedP95Ms: number;
  readonly latencyReductionPct: number;
  readonly slaTargetMet: boolean;
  readonly singleflightCoalescedRequests: number;
  readonly coalescingRatioPct: number;
  readonly cacheKeyDigest: string;
  readonly cacheControlDirective: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F21HandlerDeps {
  readonly repo?: FeatureStateRepository<
    PerfBenchmarkRunRow,
    { readonly cacheNamespace: string; readonly latencyReductionPct: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Evaluates edge caching + singleflight request coalescing performance against
 * the >= 40% P95 latency reduction SLA.
 */
export function evaluateEdgeCachingBenchmark(
  input: CreateEdgeCachingInput,
  degraded: boolean,
): EdgeCachingBenchmarkResult {
  const effectiveOptimized = degraded
    ? Math.max(input.optimizedP95Ms, input.baselineP95Ms * 0.75)
    : input.optimizedP95Ms;
  const rawReduction = ((input.baselineP95Ms - effectiveOptimized) / input.baselineP95Ms) * 100;
  const latencyReductionPct = Math.max(0, Math.min(100, Math.round(rawReduction)));
  const coalesced = Math.max(0, input.concurrentRequests - input.uniqueCacheKeys);
  const coalescingRatioPct = Number(((coalesced / input.concurrentRequests) * 100).toFixed(2));
  const cacheKeyDigest = sha256Hex(`${input.cacheNamespace}:${input.routePattern}:${input.ttlSeconds}`);
  const cacheControlDirective = degraded
    ? "no-store"
    : `public, s-maxage=${input.ttlSeconds}, stale-while-revalidate=${input.staleWhileRevalidateSeconds}`;

  return {
    cacheNamespace: input.cacheNamespace,
    routePattern: input.routePattern,
    baselineP95Ms: input.baselineP95Ms,
    optimizedP95Ms: Number(effectiveOptimized.toFixed(2)),
    latencyReductionPct,
    slaTargetMet: latencyReductionPct >= 40,
    singleflightCoalescedRequests: coalesced,
    coalescingRatioPct,
    cacheKeyDigest,
    cacheControlDirective,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F21HandlerDeps) {
  return deps?.repo ?? new PrismaPerfBenchmarkRunRepository();
}

function getLedger(deps?: F21HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F21HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: PerfBenchmarkRunRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    cacheNamespace: row.cacheNamespace,
    latencyReductionPct: row.latencyReductionPct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF21List(
  request: Request,
  deps?: F21HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F21_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F21_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF21Create(
  request: Request,
  deps?: F21HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for edge caching runs" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateEdgeCachingSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid edge caching benchmark payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted edge caching run cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F21_EVENT_TYPE, F21_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateEdgeCachingBenchmark(parsed.data, degraded);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    F21_GENESIS_CHECKSUM,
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
    cacheNamespace: parsed.data.cacheNamespace,
    latencyReductionPct: result.latencyReductionPct,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F21_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F21_EVENT_TYPE, F21_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF21Get(
  request: Request,
  id: string,
  deps?: F21HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Edge caching run not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF21Patch(
  request: Request,
  id: string,
  deps?: F21HandlerDeps,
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

  const parsed = PatchEdgeCachingSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid edge caching patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Edge caching run not found" } }, 404);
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
  const nextNamespace = parsed.data.cacheNamespace ?? existing.cacheNamespace;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    cacheNamespace: nextNamespace,
    ...(parsed.data.ttlSeconds !== undefined ? { ttlSeconds: parsed.data.ttlSeconds } : {}),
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
    cacheNamespace: nextNamespace,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F21_EVENT_TYPE, F21_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF21Delete(
  request: Request,
  id: string,
  deps?: F21HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Edge caching run not found" } }, 404);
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

export async function handleF21Stream(
  request: Request,
  id: string,
  deps?: F21HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Edge caching run not found" } }, 404);
  }

  const event = buildCloudEvent(F21_EVENT_TYPE, F21_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
