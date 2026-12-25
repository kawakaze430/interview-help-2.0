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
  type GraphSyncEntityRow,
  PrismaGraphSyncEntityRepository,
} from "@/lib/prod/batch06-repositories";

export const F28_FEATURE_CODE = "R06-F28";
export const F28_CONTRACT_ID = "contracts.rag.graph.http.v1";
export const F28_EVENT_TYPE = "com.vitatalent.r06.r42_lightrag_multi_hop_context_enrichment.v1";
export const F28_EVENT_SOURCE = "/api/v2/prod/lightrag-graph";
const F28_GENESIS_CHECKSUM = "0".repeat(64);
const F28_HOP_DECAY_FACTOR = 0.7;
const F28_TWO_HOP_SLA_MS = 200;
const F28_DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const GraphEntitySchema = z.object({
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(200),
  type: z.string().trim().min(1).max(80),
  weight: z.number().min(0.01).max(10).default(1),
});

export const GraphEdgeSchema = z.object({
  from: z.string().trim().min(1).max(120),
  to: z.string().trim().min(1).max(120),
  relation: z.string().trim().min(1).max(80),
  weight: z.number().min(0.01).max(10).default(1),
});

export const CreateLightRagGraphSchema = z.object({
  graphNamespace: z.string().trim().min(1).max(120),
  seedEntityIds: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
  entities: z.array(GraphEntitySchema).min(1).max(500),
  edges: z.array(GraphEdgeSchema).max(2000).default([]),
  maxHops: z.number().int().min(1).max(3).default(2),
  maxResults: z.number().int().min(1).max(100).default(25),
  minScore: z.number().min(0).max(100).default(0),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchLightRagGraphSchema = z.object({
  expectedVersion: z.number().int().min(1),
  graphNamespace: z.string().trim().min(1).max(120).optional(),
  hopCount: z.number().int().min(1).max(3).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "REVIEWED"]).optional(),
});

export type CreateLightRagGraphInput = z.infer<typeof CreateLightRagGraphSchema>;
export type GraphEntityInput = z.infer<typeof GraphEntitySchema>;
export type GraphEdgeInput = z.infer<typeof GraphEdgeSchema>;

export interface ScoredGraphNode {
  readonly id: string;
  readonly label: string;
  readonly type: string;
  readonly hop: number;
  readonly score: number;
}

export interface SubgraphEdge {
  readonly from: string;
  readonly to: string;
  readonly relation: string;
  readonly weight: number;
}

export interface LightRagGraphResult {
  readonly contractId: string;
  readonly graphNamespace: string;
  readonly requestedMaxHops: number;
  readonly effectiveMaxHops: number;
  readonly indexedEntityCount: number;
  readonly indexedEdgeCount: number;
  readonly seedMatchedCount: number;
  readonly cycleGuardHits: number;
  readonly nodes: readonly ScoredGraphNode[];
  readonly edges: readonly SubgraphEdge[];
  readonly subgraphDigest: string;
  readonly queryLatencyMs: number;
  readonly slaTargetMs: number;
  readonly slaTargetMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F28HandlerDeps {
  readonly repo?: FeatureStateRepository<
    GraphSyncEntityRow,
    { readonly graphNamespace: string; readonly hopCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Deterministic incremental entity/edge graph indexer and BFS multi-hop (1-3 hop)
 * neighborhood traversal with cycle guard, weighted relevance scoring, SHA-256
 * subgraph digest, and < 200ms P95 2-hop SLA (< 500ms degraded 1-hop fallback).
 */
export function evaluateLightRagGraph(
  input: CreateLightRagGraphInput,
  degraded: boolean,
): LightRagGraphResult {
  const startMs = performance.now();
  const effectiveMaxHops = degraded ? 1 : input.maxHops;

  // Incremental deterministic entity index (last write wins if duplicate id)
  const entityMap = new Map<string, GraphEntityInput>();
  for (const entity of input.entities) {
    entityMap.set(entity.id, entity);
  }

  // Deterministic adjacency list sorted by target id, relation
  const adjacency = new Map<string, GraphEdgeInput[]>();
  let indexedEdgeCount = 0;
  for (const edge of input.edges) {
    if (!entityMap.has(edge.from) || !entityMap.has(edge.to)) {
      continue;
    }
    const bucket = adjacency.get(edge.from);
    if (bucket) {
      bucket.push(edge);
    } else {
      adjacency.set(edge.from, [edge]);
    }
    indexedEdgeCount += 1;
  }
  for (const bucket of adjacency.values()) {
    bucket.sort((a, b) => a.to.localeCompare(b.to) || a.relation.localeCompare(b.relation));
  }

  // BFS multi-hop traversal with strict cycle guard
  const visitedDepth = new Map<string, number>();
  const bestScore = new Map<string, number>();
  const queue: Array<{ readonly id: string; readonly depth: number }> = [];

  const uniqueSeeds = Array.from(new Set(input.seedEntityIds)).sort();
  let seedMatchedCount = 0;
  for (const seedId of uniqueSeeds) {
    const entity = entityMap.get(seedId);
    if (!entity) continue;
    visitedDepth.set(seedId, 0);
    bestScore.set(seedId, Number(entity.weight.toFixed(4)));
    queue.push({ id: seedId, depth: 0 });
    seedMatchedCount += 1;
  }

  let cycleGuardHits = 0;
  let cursor = 0;
  while (cursor < queue.length) {
    const current = queue[cursor]!;
    cursor += 1;

    if (current.depth >= effectiveMaxHops) {
      continue;
    }

    const parentScore = bestScore.get(current.id) ?? 0;
    const neighbors = adjacency.get(current.id) ?? [];
    for (const edge of neighbors) {
      const nextDepth = current.depth + 1;
      const candidateScore = Number(
        ((parentScore * edge.weight * F28_HOP_DECAY_FACTOR) / nextDepth).toFixed(4),
      );
      const existingDepth = visitedDepth.get(edge.to);
      if (existingDepth !== undefined) {
        cycleGuardHits += 1;
        if (existingDepth === nextDepth) {
          const prevScore = bestScore.get(edge.to) ?? 0;
          if (candidateScore > prevScore) {
            bestScore.set(edge.to, candidateScore);
          }
        }
        continue;
      }
      visitedDepth.set(edge.to, nextDepth);
      bestScore.set(edge.to, candidateScore);
      queue.push({ id: edge.to, depth: nextDepth });
    }
  }

  const scoredNodes: ScoredGraphNode[] = [];
  for (const [id, hop] of visitedDepth.entries()) {
    const entity = entityMap.get(id);
    if (!entity) continue;
    const score = bestScore.get(id) ?? 0;
    if (score < input.minScore) continue;
    scoredNodes.push({
      id: entity.id,
      label: entity.label,
      type: entity.type,
      hop,
      score,
    });
  }

  scoredNodes.sort((a, b) => b.score - a.score || a.hop - b.hop || a.id.localeCompare(b.id));
  const selectedNodes = scoredNodes.slice(0, input.maxResults);
  const selectedIds = new Set(selectedNodes.map((n) => n.id));

  const subgraphEdges: SubgraphEdge[] = [];
  for (const edge of input.edges) {
    if (selectedIds.has(edge.from) && selectedIds.has(edge.to)) {
      subgraphEdges.push({
        from: edge.from,
        to: edge.to,
        relation: edge.relation,
        weight: edge.weight,
      });
    }
  }
  subgraphEdges.sort(
    (a, b) =>
      a.from.localeCompare(b.from) ||
      a.to.localeCompare(b.to) ||
      a.relation.localeCompare(b.relation),
  );

  const subgraphDigest = sha256Hex(
    canonicalJson({
      graphNamespace: input.graphNamespace,
      effectiveMaxHops,
      nodes: selectedNodes,
      edges: subgraphEdges,
    }),
  );

  const queryLatencyMs = measureLatencyMs(startMs);
  const slaTargetMs = degraded ? F28_DEGRADED_SLA_MS : F28_TWO_HOP_SLA_MS;

  return {
    contractId: F28_CONTRACT_ID,
    graphNamespace: input.graphNamespace,
    requestedMaxHops: input.maxHops,
    effectiveMaxHops,
    indexedEntityCount: entityMap.size,
    indexedEdgeCount,
    seedMatchedCount,
    cycleGuardHits,
    nodes: selectedNodes,
    edges: subgraphEdges,
    subgraphDigest,
    queryLatencyMs,
    slaTargetMs,
    slaTargetMet: queryLatencyMs <= slaTargetMs,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F28HandlerDeps) {
  return deps?.repo ?? new PrismaGraphSyncEntityRepository();
}

function getLedger(deps?: F28HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F28HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: GraphSyncEntityRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    graphNamespace: row.graphNamespace,
    hopCount: row.hopCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF28List(
  request: Request,
  deps?: F28HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F28_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F28_FEATURE_CODE,
      contractId: F28_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF28Create(
  request: Request,
  deps?: F28HandlerDeps,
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
          message: "Tenant rate limit exceeded for LightRAG graph queries",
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

  const parsed = CreateLightRagGraphSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid LightRAG graph enrichment payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted graph snapshot cannot be resurrected" } },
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
      F28_EVENT_TYPE,
      F28_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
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

  const result = evaluateLightRagGraph(parsed.data, degraded);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    F28_GENESIS_CHECKSUM,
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
    graphNamespace: parsed.data.graphNamespace,
    hopCount: result.effectiveMaxHops,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F28_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F28_EVENT_TYPE, F28_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF28Get(
  request: Request,
  id: string,
  deps?: F28HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Graph snapshot not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF28Patch(
  request: Request,
  id: string,
  deps?: F28HandlerDeps,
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

  const parsed = PatchLightRagGraphSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid LightRAG graph patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Graph snapshot not found" } }, 404);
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
  const nextNamespace = parsed.data.graphNamespace ?? existing.graphNamespace;
  const nextHopCount = parsed.data.hopCount ?? existing.hopCount;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    graphNamespace: nextNamespace,
    maxHops: nextHopCount,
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
    graphNamespace: nextNamespace,
    hopCount: nextHopCount,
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

  const event = buildCloudEvent(F28_EVENT_TYPE, F28_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF28Delete(
  request: Request,
  id: string,
  deps?: F28HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Graph snapshot not found" } }, 404);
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

export async function handleF28Stream(
  request: Request,
  id: string,
  deps?: F28HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Graph snapshot not found" } }, 404);
  }

  const event = buildCloudEvent(F28_EVENT_TYPE, F28_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
