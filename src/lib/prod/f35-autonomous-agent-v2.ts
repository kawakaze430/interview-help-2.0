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
  validateDagAcyclic,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type AutonomousAgentRunRow,
  PrismaAutonomousAgentRunRepository,
} from "@/lib/prod/batch07-repositories";

export const F35_FEATURE_CODE = "R06-F35";
export const F35_EVENT_TYPE =
  "com.vitatalent.r06.self_optimizing_autonomous_domain_agent_v2.v1";
export const F35_EVENT_SOURCE = "/api/v2/prod/autonomous-agent-v2";
const F35_GENESIS_CHECKSUM = "0".repeat(64);
const F35_SPIN_UP_SLA_MS = 1500;
const F35_DEGRADED_FALLBACK_SLA_MS = 500;
const F35_MAX_DEGRADED_STEPS = 2;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const AgentPlanStepSchema = z.object({
  id: z.string().trim().min(1).max(64),
  kind: z.enum(["PLAN", "REASON", "TOOL", "REFLECT", "SYNTHESIZE"]),
  estimatedTokens: z.number().int().min(1).max(50_000),
  description: z.string().trim().min(1).max(240),
});

export const AgentPlanEdgeSchema = z.object({
  from: z.string().trim().min(1).max(64),
  to: z.string().trim().min(1).max(64),
});

export const CreateAutonomousAgentV2Schema = z.object({
  agentProfile: z.string().trim().min(2).max(120),
  goal: z.string().trim().min(3).max(500),
  stepBudget: z.number().int().min(1).max(50).default(10),
  tokenBudget: z.number().int().min(100).max(200_000).default(16_000),
  steps: z.array(AgentPlanStepSchema).min(1).max(50),
  edges: z.array(AgentPlanEdgeSchema).max(200).default([]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchAutonomousAgentV2Schema = z.object({
  expectedVersion: z.number().int().min(1),
  agentProfile: z.string().trim().min(2).max(120).optional(),
  stepBudget: z.number().int().min(1).max(50).optional(),
  status: z
    .enum(["COMPLETED", "DEGRADED_COMPLETED", "BUDGET_EXHAUSTED", "PAUSED"])
    .optional(),
});

export type CreateAutonomousAgentV2Input = z.infer<
  typeof CreateAutonomousAgentV2Schema
>;

export interface AgentTraceEntry {
  readonly stepIndex: number;
  readonly nodeId: string;
  readonly kind: "PLAN" | "REASON" | "TOOL" | "REFLECT" | "SYNTHESIZE";
  readonly tokensUsed: number;
  readonly cumulativeTokens: number;
  readonly phaseDigestSha256: string;
}

export interface AutonomousAgentExecutionResult {
  readonly agentProfile: string;
  readonly topologicalOrder: readonly string[];
  readonly stepsPlanned: number;
  readonly stepsExecuted: number;
  readonly stepBudget: number;
  readonly effectiveStepCap: number;
  readonly tokenBudget: number;
  readonly tokensConsumed: number;
  readonly budgetExhausted: boolean;
  readonly trace: readonly AgentTraceEntry[];
  readonly executionTraceDigestSha256: string;
  readonly spinUpLatencyMs: number;
  readonly spinUpSlaMet: boolean;
  readonly fallbackSlaMet: boolean;
  readonly optimizationScore: number;
  readonly degradedFallbackUsed: boolean;
}

export interface F35HandlerDeps {
  readonly repo?: FeatureStateRepository<
    AutonomousAgentRunRow,
    { readonly agentProfile: string; readonly stepBudget: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(
  5,
  30_000,
  15_000,
  60,
  2,
);

/**
 * Deterministic bounded ReAct / plan-execute graph runner.
 * Validates DAG acyclicity via Kahn's topological sort (`validateDagAcyclic`),
 * enforces hard step and token budgets, computes a chained SHA-256 execution
 * trace digest, and reports sandbox spin-up SLA compliance (`< 1500ms`).
 */
export function executeAutonomousAgentPlan(
  tenantId: string,
  input: CreateAutonomousAgentV2Input,
  degraded: boolean,
):
  | { readonly ok: true; readonly result: AutonomousAgentExecutionResult }
  | {
      readonly ok: false;
      readonly code: "CYCLE_DETECTED" | "UNKNOWN_EDGE_NODE";
      readonly message: string;
      readonly cycleNodes?: readonly string[];
    } {
  const start = performance.now();
  const nodeMap = new Map(input.steps.map((s) => [s.id, s]));
  const nodeIds = input.steps.map((s) => s.id);

  for (const edge of input.edges) {
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) {
      return {
        ok: false,
        code: "UNKNOWN_EDGE_NODE",
        message: `Edge references unknown step node: ${edge.from} -> ${edge.to}`,
      };
    }
  }

  const dagCheck = validateDagAcyclic(nodeIds, input.edges);
  if (!dagCheck.valid) {
    return {
      ok: false,
      code: "CYCLE_DETECTED",
      message: `Agent plan graph contains a cycle involving nodes: ${dagCheck.cycleNodes.join(", ")}`,
      cycleNodes: dagCheck.cycleNodes,
    };
  }

  const effectiveStepCap = degraded
    ? Math.min(input.stepBudget, F35_MAX_DEGRADED_STEPS)
    : input.stepBudget;

  const trace: AgentTraceEntry[] = [];
  let cumulativeTokens = 0;
  let budgetExhausted = false;
  let prevDigest = sha256Hex(`${tenantId}|${input.agentProfile}|${input.goal}`);

  for (let i = 0; i < dagCheck.order.length; i++) {
    if (trace.length >= effectiveStepCap) {
      budgetExhausted = true;
      break;
    }
    const nodeId = dagCheck.order[i];
    const step = nodeMap.get(nodeId);
    if (!step) continue;

    if (cumulativeTokens + step.estimatedTokens > input.tokenBudget) {
      budgetExhausted = true;
      break;
    }

    cumulativeTokens += step.estimatedTokens;
    const phaseDigestSha256 = sha256Hex(
      `${prevDigest}|${i}|${nodeId}|${step.kind}|${step.estimatedTokens}`,
    );
    prevDigest = phaseDigestSha256;

    trace.push({
      stepIndex: i,
      nodeId,
      kind: step.kind,
      tokensUsed: step.estimatedTokens,
      cumulativeTokens,
      phaseDigestSha256,
    });
  }

  const executionTraceDigestSha256 = sha256Hex(canonicalJson(trace));
  const spinUpLatencyMs = Number((performance.now() - start).toFixed(3));
  const completionRatio =
    dagCheck.order.length > 0 ? trace.length / dagCheck.order.length : 0;
  const efficiencyRatio =
    input.tokenBudget > 0 ? 1 - cumulativeTokens / input.tokenBudget : 0;
  const optimizationScore = Number(
    Math.max(
      0,
      Math.min(1, completionRatio * 0.7 + Math.max(0, efficiencyRatio) * 0.3),
    ).toFixed(4),
  );

  return {
    ok: true,
    result: {
      agentProfile: input.agentProfile,
      topologicalOrder: dagCheck.order,
      stepsPlanned: dagCheck.order.length,
      stepsExecuted: trace.length,
      stepBudget: input.stepBudget,
      effectiveStepCap,
      tokenBudget: input.tokenBudget,
      tokensConsumed: cumulativeTokens,
      budgetExhausted,
      trace,
      executionTraceDigestSha256,
      spinUpLatencyMs,
      spinUpSlaMet: spinUpLatencyMs < F35_SPIN_UP_SLA_MS,
      fallbackSlaMet: spinUpLatencyMs < F35_DEGRADED_FALLBACK_SLA_MS,
      optimizationScore,
      degradedFallbackUsed: degraded,
    },
  };
}

function getRepo(deps?: F35HandlerDeps) {
  return deps?.repo ?? new PrismaAutonomousAgentRunRepository();
}

function getLedger(deps?: F35HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F35HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: AutonomousAgentRunRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    agentProfile: row.agentProfile,
    stepBudget: row.stepBudget,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF35List(
  request: Request,
  deps?: F35HandlerDeps,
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
  const limit = limitRaw
    ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100)
    : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F35_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F35_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF35Create(
  request: Request,
  deps?: F35HandlerDeps,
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
          message: "Tenant rate limit exceeded for autonomous agent v2",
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
      {
        error: {
          code: "INVALID_JSON",
          message: "Request body must be valid JSON",
        },
      },
      400,
    );
  }

  const parsed = CreateAutonomousAgentV2Schema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid autonomous agent v2 run payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  if (
    parsed.data.targetTenantId &&
    parsed.data.targetTenantId !== auth.principal.tenantId
  ) {
    return jsonNoStore(
      {
        error: {
          code: "NOT_FOUND",
          message: "Cross-tenant resource access denied",
        },
      },
      404,
    );
  }

  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() ||
    request.headers.get("x-idempotency-key")?.trim() ||
    randomUUID();
  const payloadHash = computePayloadHash(parsed.data);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(
    auth.principal.tenantId,
    idempotencyKey,
  );
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted autonomous agent run cannot be resurrected",
          },
        },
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
      F35_EVENT_TYPE,
      F35_EVENT_SOURCE,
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

  const degraded =
    parsed.data.simulateDegraded ||
    resilience.isDegraded(auth.principal.tenantId);

  const execution = executeAutonomousAgentPlan(
    auth.principal.tenantId,
    parsed.data,
    degraded,
  );
  if (!execution.ok) {
    return jsonNoStore(
      {
        error: {
          code: execution.code,
          message: execution.message,
          ...(execution.cycleNodes ? { cycleNodes: execution.cycleNodes } : {}),
        },
      },
      400,
    );
  }

  if (parsed.data.simulateDegraded) {
    resilience.recordFailure(auth.principal.tenantId);
  } else {
    resilience.recordSuccess(auth.principal.tenantId);
  }

  const status = degraded
    ? "DEGRADED_COMPLETED"
    : execution.result.budgetExhausted
      ? "BUDGET_EXHAUSTED"
      : "COMPLETED";

  const auditChecksum = computeChainedAuditChecksum(
    F35_GENESIS_CHECKSUM,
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
    agentProfile: parsed.data.agentProfile,
    stepBudget: parsed.data.stepBudget,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: execution.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F35_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, execution.result.stepsExecuted),
  });

  const event = buildCloudEvent(
    F35_EVENT_TYPE,
    F35_EVENT_SOURCE,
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

export async function handleF35Get(
  request: Request,
  id: string,
  deps?: F35HandlerDeps,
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
      {
        error: {
          code: "NOT_FOUND",
          message: "Autonomous agent run not found",
        },
      },
      404,
    );
  }
  return jsonNoStore(
    {
      ...serializeRow(row),
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF35Patch(
  request: Request,
  id: string,
  deps?: F35HandlerDeps,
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
      {
        error: {
          code: "INVALID_JSON",
          message: "Request body must be valid JSON",
        },
      },
      400,
    );
  }

  const parsed = PatchAutonomousAgentV2Schema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid autonomous agent patch payload",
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
      {
        error: {
          code: "NOT_FOUND",
          message: "Autonomous agent run not found",
        },
      },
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
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    ...(parsed.data.agentProfile !== undefined
      ? { agentProfile: parsed.data.agentProfile }
      : {}),
    ...(parsed.data.stepBudget !== undefined
      ? { stepBudget: parsed.data.stepBudget }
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
    ...(parsed.data.agentProfile !== undefined
      ? { agentProfile: parsed.data.agentProfile }
      : {}),
    ...(parsed.data.stepBudget !== undefined
      ? { stepBudget: parsed.data.stepBudget }
      : {}),
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Concurrent modification detected",
        },
      },
      409,
    );
  }

  const event = buildCloudEvent(
    F35_EVENT_TYPE,
    F35_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    {
      ...serializeRow(updated),
      event,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF35Delete(
  request: Request,
  id: string,
  deps?: F35HandlerDeps,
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
      {
        error: {
          code: "NOT_FOUND",
          message: "Autonomous agent run not found",
        },
      },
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

export async function handleF35Stream(
  request: Request,
  id: string,
  deps?: F35HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      {
        error: {
          code: "NOT_FOUND",
          message: "Autonomous agent run not found",
        },
      },
      404,
    );
  }

  const event = buildCloudEvent(
    F35_EVENT_TYPE,
    F35_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}
