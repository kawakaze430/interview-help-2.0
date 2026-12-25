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
  PrismaRegionalShardDirectoryRepository,
  type RegionalShardDirectoryRow,
} from "@/lib/prod/batch08-repositories";

export const F36_FEATURE_CODE = "R06-F36";
export const F36_EVENT_TYPE = "com.vitatalent.r06.active_active_multi_region_geo_replication.v1";
export const F36_EVENT_SOURCE = "/api/v2/prod/multi-region";
const F36_GENESIS_CHECKSUM = "0".repeat(64);
const F36_EDGE_TTFB_SLA_MS = 80;
const F36_DEGRADED_FALLBACK_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const SUPPORTED_REGIONS = [
  "us-east-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
  "ap-south-1",
  "ap-northeast-1",
] as const;

export type SupportedRegion = (typeof SUPPORTED_REGIONS)[number];

export const RESIDENCY_ZONES = ["GLOBAL", "US_ONLY", "EU_ONLY", "APAC_ONLY"] as const;
export type ResidencyZone = (typeof RESIDENCY_ZONES)[number];

const REGION_RESIDENCY_MAP: Record<SupportedRegion, Exclude<ResidencyZone, "GLOBAL">> = {
  "us-east-1": "US_ONLY",
  "us-west-2": "US_ONLY",
  "eu-west-1": "EU_ONLY",
  "eu-central-1": "EU_ONLY",
  "ap-south-1": "APAC_ONLY",
  "ap-northeast-1": "APAC_ONLY",
};

const REGION_BASE_EDGE_TTFB_MS: Record<SupportedRegion, number> = {
  "us-east-1": 24,
  "us-west-2": 29,
  "eu-west-1": 27,
  "eu-central-1": 25,
  "ap-south-1": 34,
  "ap-northeast-1": 31,
};

export function isRegionAllowedInResidency(
  region: SupportedRegion,
  residencyZone: ResidencyZone,
): boolean {
  if (residencyZone === "GLOBAL") return true;
  return REGION_RESIDENCY_MAP[region] === residencyZone;
}

export const CreateMultiRegionSchema = z
  .object({
    homeRegion: z.enum(SUPPORTED_REGIONS),
    replicaRegions: z.array(z.enum(SUPPORTED_REGIONS)).min(1).max(SUPPORTED_REGIONS.length),
    residencyZone: z.enum(RESIDENCY_ZONES).default("GLOBAL"),
    replicationMode: z.enum(["ACTIVE_ACTIVE", "ACTIVE_PASSIVE"]).default("ACTIVE_ACTIVE"),
    consistencyLevel: z.enum(["STRONG_QUORUM", "BOUNDED_STALENESS", "EVENTUAL"]).default("STRONG_QUORUM"),
    maxEdgeTtfbMs: z.number().int().min(10).max(200).default(F36_EDGE_TTFB_SLA_MS),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    if (!isRegionAllowedInResidency(data.homeRegion, data.residencyZone)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["homeRegion"],
        message: `homeRegion ${data.homeRegion} violates data residency zone ${data.residencyZone}`,
      });
    }
    for (let i = 0; i < data.replicaRegions.length; i++) {
      const region = data.replicaRegions[i]!;
      if (!isRegionAllowedInResidency(region, data.residencyZone)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["replicaRegions", i],
          message: `replicaRegion ${region} violates data residency zone ${data.residencyZone}`,
        });
      }
    }
  });

export const PatchMultiRegionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  homeRegion: z.enum(SUPPORTED_REGIONS).optional(),
  replicaRegions: z.array(z.enum(SUPPORTED_REGIONS)).min(1).max(SUPPORTED_REGIONS.length).optional(),
  residencyZone: z.enum(RESIDENCY_ZONES).optional(),
  status: z.enum(["ACTIVE", "DRAINING", "DEGRADED_SINGLE_REGION"]).optional(),
});

export type CreateMultiRegionInput = z.infer<typeof CreateMultiRegionSchema>;

export interface GeoDnsRouteEntry {
  readonly region: SupportedRegion;
  readonly role: "PRIMARY" | "ACTIVE_REPLICA" | "PASSIVE_REPLICA";
  readonly weight: number;
  readonly geoDnsRecord: string;
  readonly residencyZone: Exclude<ResidencyZone, "GLOBAL">;
  readonly failoverPriority: number;
  readonly estimatedEdgeTtfbMs: number;
}

export interface MultiRegionEvaluation {
  readonly homeRegion: SupportedRegion;
  readonly activeRegions: readonly SupportedRegion[];
  readonly replicaRegionsCount: number;
  readonly residencyZone: ResidencyZone;
  readonly residencyCompliant: boolean;
  readonly replicationMode: "ACTIVE_ACTIVE" | "ACTIVE_PASSIVE" | "SINGLE_REGION_FALLBACK";
  readonly consistencyLevel: "STRONG_QUORUM" | "BOUNDED_STALENESS" | "EVENTUAL";
  readonly routingTable: readonly GeoDnsRouteEntry[];
  readonly routingTableDigestSha256: string;
  readonly quorumSize: number;
  readonly writeQuorumMet: boolean;
  readonly readQuorumMet: boolean;
  readonly globalP95EdgeTtfbMs: number;
  readonly edgeTtfbSlaMs: number;
  readonly edgeTtfbSlaMet: boolean;
  readonly evaluationLatencyMs: number;
  readonly degradedFallbackUsed: boolean;
  readonly degradedFallbackSlaMet: boolean;
}

export interface F36HandlerDeps {
  readonly repo?: FeatureStateRepository<
    RegionalShardDirectoryRow,
    { readonly homeRegion: string; readonly replicaRegionsCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Computes deterministic Geo-DNS + tenant home-region routing table, quorum size,
 * data-residency compliance, SHA-256 routing table digest, and P95 edge-to-region TTFB SLA check.
 */
export function evaluateMultiRegionTopology(
  tenantId: string,
  input: CreateMultiRegionInput,
  degraded: boolean,
): MultiRegionEvaluation {
  const startMs = performance.now();
  const uniqueReplicas = Array.from(new Set([input.homeRegion, ...input.replicaRegions])).sort();

  const activeRegions: readonly SupportedRegion[] = degraded
    ? [input.homeRegion]
    : uniqueReplicas;

  const residencyCompliant = activeRegions.every((region) =>
    isRegionAllowedInResidency(region, input.residencyZone),
  );

  const orderedRegions = [
    input.homeRegion,
    ...activeRegions.filter((r) => r !== input.homeRegion),
  ];

  const primaryWeight = degraded ? 100 : Math.max(40, Math.round(100 / orderedRegions.length) + 10);
  const remainingWeight = Math.max(0, 100 - primaryWeight);
  const secondaryCount = Math.max(1, orderedRegions.length - 1);
  const baseSecondaryWeight = Math.floor(remainingWeight / secondaryCount);

  const tenantHashPrefix = sha256Hex(tenantId).slice(0, 8);
  const routingTable: GeoDnsRouteEntry[] = orderedRegions.map((region, idx) => {
    const isPrimary = idx === 0;
    const isLast = idx === orderedRegions.length - 1;
    const distributedRemainder = remainingWeight - baseSecondaryWeight * secondaryCount;
    const weight = isPrimary
      ? primaryWeight
      : baseSecondaryWeight + (isLast ? distributedRemainder : 0);
    const role: GeoDnsRouteEntry["role"] = isPrimary
      ? "PRIMARY"
      : input.replicationMode === "ACTIVE_ACTIVE"
        ? "ACTIVE_REPLICA"
        : "PASSIVE_REPLICA";
    const baseTtfb = REGION_BASE_EDGE_TTFB_MS[region];
    // Multi-region active-active geo-routing keeps edge-to-region TTFB low; single-region fallback adds modest cross-region hop penalty.
    const estimatedEdgeTtfbMs = degraded ? baseTtfb + 28 : baseTtfb;

    return {
      region,
      role,
      weight,
      geoDnsRecord: `${tenantHashPrefix}.${region}.geo.vitatalent.internal`,
      residencyZone: REGION_RESIDENCY_MAP[region],
      failoverPriority: idx + 1,
      estimatedEdgeTtfbMs,
    };
  });

  const quorumSize = Math.floor(activeRegions.length / 2) + 1;
  const writeQuorumMet = activeRegions.length >= quorumSize;
  const readQuorumMet = activeRegions.length >= 1;

  const sortedTtfbs = routingTable.map((entry) => entry.estimatedEdgeTtfbMs).sort((a, b) => a - b);
  const p95Index = Math.min(
    sortedTtfbs.length - 1,
    Math.max(0, Math.ceil(sortedTtfbs.length * 0.95) - 1),
  );
  const globalP95EdgeTtfbMs = sortedTtfbs[p95Index] ?? REGION_BASE_EDGE_TTFB_MS[input.homeRegion];
  const edgeTtfbSlaMet = globalP95EdgeTtfbMs < input.maxEdgeTtfbMs && globalP95EdgeTtfbMs < F36_EDGE_TTFB_SLA_MS;

  const routingTableDigestSha256 = sha256Hex(
    canonicalJson({
      tenantId,
      homeRegion: input.homeRegion,
      residencyZone: input.residencyZone,
      replicationMode: degraded ? "SINGLE_REGION_FALLBACK" : input.replicationMode,
      consistencyLevel: input.consistencyLevel,
      quorumSize,
      routingTable,
    }),
  );

  const evaluationLatencyMs = measureLatencyMs(startMs);

  return {
    homeRegion: input.homeRegion,
    activeRegions,
    replicaRegionsCount: activeRegions.length,
    residencyZone: input.residencyZone,
    residencyCompliant,
    replicationMode: degraded ? "SINGLE_REGION_FALLBACK" : input.replicationMode,
    consistencyLevel: input.consistencyLevel,
    routingTable,
    routingTableDigestSha256,
    quorumSize,
    writeQuorumMet,
    readQuorumMet,
    globalP95EdgeTtfbMs,
    edgeTtfbSlaMs: Math.min(input.maxEdgeTtfbMs, F36_EDGE_TTFB_SLA_MS),
    edgeTtfbSlaMet,
    evaluationLatencyMs,
    degradedFallbackUsed: degraded,
    degradedFallbackSlaMet: evaluationLatencyMs < F36_DEGRADED_FALLBACK_SLA_MS,
  };
}

function getRepo(deps?: F36HandlerDeps) {
  return deps?.repo ?? new PrismaRegionalShardDirectoryRepository();
}

function getLedger(deps?: F36HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F36HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: RegionalShardDirectoryRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    homeRegion: row.homeRegion,
    replicaRegionsCount: row.replicaRegionsCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF36List(
  request: Request,
  deps?: F36HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F36_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F36_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF36Create(
  request: Request,
  deps?: F36HandlerDeps,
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
          message: "Tenant rate limit exceeded for multi-region geo-replication",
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

  const parsed = CreateMultiRegionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid multi-region geo-replication payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted regional shard directory cannot be resurrected" } },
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
    const event = buildCloudEvent(F36_EVENT_TYPE, F36_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateMultiRegionTopology(auth.principal.tenantId, parsed.data, degraded);
  const status = degraded ? "DEGRADED_SINGLE_REGION" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F36_GENESIS_CHECKSUM,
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
    homeRegion: result.homeRegion,
    replicaRegionsCount: result.replicaRegionsCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F36_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.replicaRegionsCount),
  });

  const event = buildCloudEvent(F36_EVENT_TYPE, F36_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF36Get(
  request: Request,
  id: string,
  deps?: F36HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Regional shard directory not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF36Patch(
  request: Request,
  id: string,
  deps?: F36HandlerDeps,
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

  const parsed = PatchMultiRegionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid multi-region patch payload",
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
      { error: { code: "NOT_FOUND", message: "Regional shard directory not found" } },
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

  const existingPayload = existing.payloadJson as Record<string, unknown>;
  const mergedCandidate = {
    ...existingPayload,
    ...(parsed.data.homeRegion !== undefined ? { homeRegion: parsed.data.homeRegion } : {}),
    ...(parsed.data.replicaRegions !== undefined
      ? { replicaRegions: parsed.data.replicaRegions }
      : {}),
    ...(parsed.data.residencyZone !== undefined
      ? { residencyZone: parsed.data.residencyZone }
      : {}),
  };

  const validatedMerged = CreateMultiRegionSchema.safeParse(mergedCandidate);
  if (!validatedMerged.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Patched topology violates regional or data-residency constraints",
          details: validatedMerged.error.flatten(),
        },
      },
      400,
    );
  }

  const nextStatus = parsed.data.status ?? existing.status;
  const degraded = nextStatus === "DEGRADED_SINGLE_REGION";
  const nextResult = evaluateMultiRegionTopology(
    auth.principal.tenantId,
    validatedMerged.data,
    degraded,
  );
  const nextHash = computePayloadHash(validatedMerged.data);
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
    homeRegion: nextResult.homeRegion,
    replicaRegionsCount: nextResult.replicaRegionsCount,
    payloadJson: validatedMerged.data as unknown as Prisma.InputJsonValue,
    resultJson: nextResult as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: degraded,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(F36_EVENT_TYPE, F36_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF36Delete(
  request: Request,
  id: string,
  deps?: F36HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Regional shard directory not found" } },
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

export async function handleF36Stream(
  request: Request,
  id: string,
  deps?: F36HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Regional shard directory not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F36_EVENT_TYPE, F36_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
