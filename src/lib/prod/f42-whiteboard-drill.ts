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
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaWhiteboardDrillSessionRepository,
  type WhiteboardDrillSessionRow,
} from "@/lib/prod/batch09-repositories";

export const F42_FEATURE_CODE = "R06-F42";
export const F42_EVENT_TYPE = "com.vitatalent.r06.whiteboard_architecture_drill_studio.v1";
export const F42_EVENT_SOURCE = "/api/v2/prod/whiteboard-drill";
const F42_GENESIS_CHECKSUM = "0".repeat(64);
const F42_CRITIQUE_SLA_MS = 2000;
const F42_DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const NODE_KINDS = [
  "client",
  "gateway",
  "service",
  "cache",
  "queue",
  "database",
  "storage",
  "worker",
] as const;

export const EDGE_PROTOCOLS = ["http", "grpc", "sql", "async", "tcp"] as const;

export const DiagramNodeSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9._-]+$/i, "node id must be alphanumeric with ._-"),
  kind: z.enum(NODE_KINDS),
  label: z.string().trim().min(1).max(120).optional(),
  replicated: z.boolean().default(false),
});

export const DiagramEdgeSchema = z.object({
  from: z.string().trim().min(1).max(64),
  to: z.string().trim().min(1).max(64),
  protocol: z.enum(EDGE_PROTOCOLS).default("http"),
});

export const CreateWhiteboardDrillSchema = z
  .object({
    templateSlug: z
      .string()
      .trim()
      .min(2)
      .max(96)
      .regex(/^[a-z0-9._-]+$/i, "templateSlug must be alphanumeric with ._-"),
    targetQps: z.number().int().min(1).max(10_000_000).default(1000),
    nodes: z.array(DiagramNodeSchema).min(1).max(200),
    edges: z.array(DiagramEdgeSchema).max(500).default([]),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    const nodeIds = new Set<string>();
    for (let i = 0; i < data.nodes.length; i += 1) {
      const node = data.nodes[i];
      if (!node) continue;
      if (nodeIds.has(node.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["nodes", i, "id"],
          message: `Duplicate node id: ${node.id}`,
        });
      }
      nodeIds.add(node.id);
    }
    for (let i = 0; i < data.edges.length; i += 1) {
      const edge = data.edges[i];
      if (!edge) continue;
      if (!nodeIds.has(edge.from)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["edges", i, "from"],
          message: `Unknown source node id: ${edge.from}`,
        });
      }
      if (!nodeIds.has(edge.to)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["edges", i, "to"],
          message: `Unknown target node id: ${edge.to}`,
        });
      }
    }
  });

export const PatchWhiteboardDrillSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["ANALYZED", "IN_PROGRESS", "COMPLETED", "ARCHIVED", "DEGRADED_FALLBACK"])
    .optional(),
});

export type CreateWhiteboardDrillInput = z.infer<typeof CreateWhiteboardDrillSchema>;

export interface ArchitectureFinding {
  readonly code: "SPOF" | "MISSING_CACHE" | "MISSING_QUEUE" | "BOTTLENECK";
  readonly severity: "HIGH" | "MEDIUM";
  readonly nodeId: string | null;
  readonly summary: string;
}

export interface WhiteboardCritiqueResult {
  readonly templateSlug: string;
  readonly targetQps: number;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly findings: readonly ArchitectureFinding[];
  readonly bottleneckCount: number;
  readonly followUpProbes: readonly string[];
  readonly diagramDigestSha256: string;
  readonly critiqueLatencyMs: number;
  readonly critiqueSlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
  readonly degradedSlaMet: boolean;
}

export interface F42HandlerDeps {
  readonly repo?: FeatureStateRepository<
    WhiteboardDrillSessionRow,
    { readonly templateSlug: string; readonly bottleneckCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function getRepo(deps?: F42HandlerDeps) {
  return deps?.repo ?? new PrismaWhiteboardDrillSessionRepository();
}

function getLedger(deps?: F42HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F42HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

export function evaluateWhiteboardArchitecture(
  input: CreateWhiteboardDrillInput,
  degraded: boolean,
): WhiteboardCritiqueResult {
  const start = performance.now();
  const inDegree = new Map<string, number>();
  const kinds = new Set<string>();

  for (const node of input.nodes) {
    inDegree.set(node.id, 0);
    kinds.add(node.kind);
  }
  for (const edge of input.edges) {
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const findings: ArchitectureFinding[] = [];
  const probes: string[] = [];

  for (const node of input.nodes) {
    const fanIn = inDegree.get(node.id) ?? 0;
    if ((node.kind === "database" || node.kind === "gateway") && !node.replicated && fanIn >= 2) {
      findings.push({
        code: "SPOF",
        severity: "HIGH",
        nodeId: node.id,
        summary: `Non-replicated ${node.kind} "${node.id}" has fan-in ${fanIn} and is a single point of failure.`,
      });
      probes.push(
        `If ${node.kind} "${node.id}" fails during peak load (${input.targetQps} QPS), how do you prevent a full outage across its ${fanIn} callers?`,
      );
    } else if (!degraded && !node.replicated && fanIn >= 4) {
      findings.push({
        code: "BOTTLENECK",
        severity: "MEDIUM",
        nodeId: node.id,
        summary: `Non-replicated ${node.kind} "${node.id}" handles fan-in ${fanIn}, creating a potential bottleneck.`,
      });
      probes.push(
        `How would you partition or horizontally scale "${node.id}" once its fan-in exceeds ${fanIn} upstream dependencies?`,
      );
    }
  }

  if (input.targetQps >= 5000 && !kinds.has("cache")) {
    findings.push({
      code: "MISSING_CACHE",
      severity: "MEDIUM",
      nodeId: null,
      summary: `Target ${input.targetQps} QPS has no cache layer to absorb read amplification.`,
    });
    if (!degraded) {
      probes.push(
        `At ${input.targetQps} QPS without a cache layer, what is your read-through/write-through strategy to keep p99 database latency bounded?`,
      );
    }
  }

  if (input.targetQps >= 10_000 && !kinds.has("queue")) {
    findings.push({
      code: "MISSING_QUEUE",
      severity: "MEDIUM",
      nodeId: null,
      summary: `Target ${input.targetQps} QPS has no async queue to absorb write bursts and backpressure.`,
    });
    if (!degraded) {
      probes.push(
        `Without a queue at ${input.targetQps} QPS, how do you shed load and preserve durability during downstream brownouts?`,
      );
    }
  }

  if (probes.length === 0) {
    probes.push(
      degraded
        ? `Fallback probe: verify failover RTO/RPO for template "${input.templateSlug}" at ${input.targetQps} QPS.`
        : `Your graph shows no immediate SPOFs at ${input.targetQps} QPS—what breaks first if traffic spikes 10x in 60 seconds?`,
    );
  }

  const diagramDigestSha256 = sha256Hex(
    canonicalJson({
      templateSlug: input.templateSlug,
      targetQps: input.targetQps,
      nodes: input.nodes,
      edges: input.edges,
    }),
  );

  const critiqueLatencyMs = Number((performance.now() - start).toFixed(3));
  return {
    templateSlug: input.templateSlug,
    targetQps: input.targetQps,
    nodeCount: input.nodes.length,
    edgeCount: input.edges.length,
    findings,
    bottleneckCount: findings.length,
    followUpProbes: probes,
    diagramDigestSha256,
    critiqueLatencyMs,
    critiqueSlaMet: critiqueLatencyMs < F42_CRITIQUE_SLA_MS,
    degradedFallbackUsed: degraded,
    degradedSlaMet: !degraded || critiqueLatencyMs < F42_DEGRADED_SLA_MS,
  };
}

function serializeRow(row: WhiteboardDrillSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    templateSlug: row.templateSlug,
    bottleneckCount: row.bottleneckCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF42List(
  request: Request,
  deps?: F42HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F42_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F42_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF42Create(
  request: Request,
  deps?: F42HandlerDeps,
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
          message: "Tenant rate limit exceeded for whiteboard drill critique",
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

  const parsed = CreateWhiteboardDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid whiteboard drill payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted whiteboard drill cannot be resurrected" } },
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
      F42_EVENT_TYPE,
      F42_EVENT_SOURCE,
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

  const result = evaluateWhiteboardArchitecture(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "ANALYZED";
  const auditChecksum = computeChainedAuditChecksum(
    F42_GENESIS_CHECKSUM,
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
    templateSlug: parsed.data.templateSlug,
    bottleneckCount: result.bottleneckCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F42_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.bottleneckCount),
  });

  const event = buildCloudEvent(
    F42_EVENT_TYPE,
    F42_EVENT_SOURCE,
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

export async function handleF42Get(
  request: Request,
  id: string,
  deps?: F42HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Whiteboard drill session not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF42Patch(
  request: Request,
  id: string,
  deps?: F42HandlerDeps,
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

  const parsed = PatchWhiteboardDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid whiteboard drill patch payload",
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
      { error: { code: "NOT_FOUND", message: "Whiteboard drill session not found" } },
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
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(
    F42_EVENT_TYPE,
    F42_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF42Delete(
  request: Request,
  id: string,
  deps?: F42HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Whiteboard drill session not found" } },
      404,
    );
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

export async function handleF42Stream(
  request: Request,
  id: string,
  deps?: F42HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Whiteboard drill session not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F42_EVENT_TYPE, F42_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
