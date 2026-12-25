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
  PrismaProjectKnowledgeGraphRepository,
  type ProjectKnowledgeGraphRow,
} from "@/lib/prod/batch12-repositories";

export const F59_FEATURE_CODE = "R06-F59";
export const F59_EVENT_TYPE = "com.vitatalent.r06.personal_project_knowledge_graph.v1";
export const F59_EVENT_SOURCE = "/api/v2/prod/project-knowledge-graph";
const F59_GENESIS_CHECKSUM = "0".repeat(64);
export const F59_LOOKUP_SLA_MS = 150;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const GraphNodeSchema = z.object({
  id: z.string().trim().min(1).max(64),
  kind: z.enum(["role", "project", "metric", "bug_fix", "architecture_decision"]),
  label: z.string().trim().min(2).max(160),
  summary: z.string().trim().min(4).max(600),
});

const GraphEdgeSchema = z.object({
  from: z.string().trim().min(1).max(64),
  to: z.string().trim().min(1).max(64),
  relation: z.enum(["led", "improved", "resolved", "decided", "depends_on"]),
});

export const CreateProjectKnowledgeGraphSchema = z.object({
  queryPrompt: z.string().trim().min(3).max(400),
  nodes: z.array(GraphNodeSchema).min(2).max(100),
  edges: z.array(GraphEdgeSchema).min(1).max(200),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchProjectKnowledgeGraphSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["INDEXED", "VERIFIED", "STALE", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateProjectKnowledgeGraphInput = z.infer<typeof CreateProjectKnowledgeGraphSchema>;

export interface TwoHopProofMatch {
  readonly nodeId: string;
  readonly kind: string;
  readonly label: string;
  readonly hops: number;
  readonly relevanceScore: number;
}

export interface ProjectKnowledgeGraphResult {
  readonly queryPrompt: string;
  readonly dagAcyclicVerified: boolean;
  readonly topologicalOrder: readonly string[];
  readonly twoHopMatches: readonly TwoHopProofMatch[];
  readonly lookupSlaMs: number;
  readonly lookupWithinSla: boolean;
  readonly graphDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F59HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ProjectKnowledgeGraphRow,
    { readonly nodeCount: number; readonly twoHopMatchesCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/** Kahn's algorithm DAG cycle verification */
export function validateDagKahn(
  nodeIds: readonly string[],
  edges: readonly { readonly from: string; readonly to: string }[],
): { readonly ok: true; readonly order: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const nodeSet = new Set(nodeIds);
  if (nodeSet.size !== nodeIds.length) {
    return { ok: false, reason: "Duplicate node IDs are not permitted" };
  }

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }

  for (const edge of edges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to)) {
      return { ok: false, reason: `Edge references unknown node (${edge.from} -> ${edge.to})` };
    }
    if (edge.from === edge.to) {
      return { ok: false, reason: `Self-loop cycle detected on node ${edge.from}` };
    }
    adj.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length !== nodeIds.length) {
    return { ok: false, reason: "Cycle detected in project knowledge graph (Kahn DAG check failed)" };
  }
  return { ok: true, order };
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3),
  );
}

export function queryProjectKnowledgeGraph(
  input: CreateProjectKnowledgeGraphInput,
  topologicalOrder: readonly string[],
  degraded: boolean,
  elapsedMs: number,
): ProjectKnowledgeGraphResult {
  const queryTokens = tokenize(input.queryPrompt);
  const undirected = new Map<string, string[]>();
  for (const n of input.nodes) undirected.set(n.id, []);
  for (const e of input.edges) {
    undirected.get(e.from)?.push(e.to);
    undirected.get(e.to)?.push(e.from);
  }

  const scoredSeeds = input.nodes
    .map((n) => {
      const tokens = tokenize(`${n.label} ${n.summary}`);
      let overlap = 0;
      for (const t of queryTokens) {
        if (tokens.has(t)) overlap += 1;
      }
      return { node: n, overlap };
    })
    .sort((a, b) => b.overlap - a.overlap);

  const seed = scoredSeeds[0]?.node ?? input.nodes[0]!;
  const maxHops = degraded ? 1 : 2;
  const dist = new Map<string, number>([[seed.id, 0]]);
  const bfsQueue: string[] = [seed.id];

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    const d = dist.get(cur) ?? 0;
    if (d >= maxHops) continue;
    for (const nb of undirected.get(cur) ?? []) {
      if (!dist.has(nb)) {
        dist.set(nb, d + 1);
        bfsQueue.push(nb);
      }
    }
  }

  const nodeMap = new Map(input.nodes.map((n) => [n.id, n]));
  const twoHopMatches: TwoHopProofMatch[] = [...dist.entries()]
    .map(([nodeId, hops]) => {
      const n = nodeMap.get(nodeId)!;
      const tokens = tokenize(`${n.label} ${n.summary}`);
      let overlap = 0;
      for (const t of queryTokens) {
        if (tokens.has(t)) overlap += 1;
      }
      const relevanceScore = Number(
        Math.min(1, (overlap + 1) / (Math.max(queryTokens.size, 1) + hops)).toFixed(3),
      );
      return { nodeId: n.id, kind: n.kind, label: n.label, hops, relevanceScore };
    })
    .sort((a, b) => b.relevanceScore - a.relevanceScore || a.hops - b.hops);

  const graphDigestSha256 = sha256Hex(
    `${topologicalOrder.join(",")}|${input.edges.map((e) => `${e.from}->${e.to}`).join(",")}`,
  );

  return {
    queryPrompt: input.queryPrompt,
    dagAcyclicVerified: true,
    topologicalOrder,
    twoHopMatches,
    lookupSlaMs: F59_LOOKUP_SLA_MS,
    lookupWithinSla: elapsedMs < F59_LOOKUP_SLA_MS,
    graphDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F59HandlerDeps) {
  return deps?.repo ?? new PrismaProjectKnowledgeGraphRepository();
}

function getLedger(deps?: F59HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F59HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ProjectKnowledgeGraphRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    nodeCount: row.nodeCount,
    twoHopMatchesCount: row.twoHopMatchesCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF59List(
  request: Request,
  deps?: F59HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F59_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F59_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF59Create(
  request: Request,
  deps?: F59HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for knowledge graph" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateProjectKnowledgeGraphSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid project knowledge graph payload",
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

  const dagCheck = validateDagKahn(
    parsed.data.nodes.map((n) => n.id),
    parsed.data.edges,
  );
  if (!dagCheck.ok) {
    return jsonNoStore(
      { error: { code: "DAG_CYCLE_ERROR", message: dagCheck.reason } },
      400,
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
        { error: { code: "NOT_FOUND", message: "Deleted project knowledge graph cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F59_EVENT_TYPE, F59_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = queryProjectKnowledgeGraph(
    parsed.data,
    dagCheck.order,
    degraded,
    performance.now() - startMs,
  );
  const status = degraded ? "DEGRADED_FALLBACK" : "INDEXED";
  const auditChecksum = computeChainedAuditChecksum(
    F59_GENESIS_CHECKSUM,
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
    nodeCount: parsed.data.nodes.length,
    twoHopMatchesCount: result.twoHopMatches.length,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F59_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F59_EVENT_TYPE, F59_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF59Get(
  request: Request,
  id: string,
  deps?: F59HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Project knowledge graph not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF59Patch(
  request: Request,
  id: string,
  deps?: F59HandlerDeps,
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

  const parsed = PatchProjectKnowledgeGraphSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid project knowledge graph patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Project knowledge graph not found" } }, 404);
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

  const event = buildCloudEvent(F59_EVENT_TYPE, F59_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF59Delete(
  request: Request,
  id: string,
  deps?: F59HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Project knowledge graph not found" } }, 404);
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

export async function handleF59Stream(
  request: Request,
  id: string,
  deps?: F59HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Project knowledge graph not found" } }, 404);
  }

  const event = buildCloudEvent(F59_EVENT_TYPE, F59_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
