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
  type AutonomousNlExecutionRow,
  PrismaAutonomousNlExecutionRepository,
} from "@/lib/prod/batch16-repositories";

export const F80_FEATURE_CODE = "R06-F80";
export const F80_EVENT_TYPE = "com.vitatalent.r06.autonomous_natural_language_ai_execution.v1";
export const F80_EVENT_SOURCE = "/api/v2/prod/autonomous-nl-execution";
const F80_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const ExecutionStepSchema = z.object({
  stepId: z.string().trim().min(1).max(64),
  action: z.string().trim().min(2).max(160),
  dependsOn: z.array(z.string().trim().min(1).max(64)).max(10).default([]),
  requiresApproval: z.boolean().default(false),
});

export const CreateAutonomousNlExecutionSchema = z.object({
  naturalLanguagePrompt: z.string().trim().min(10).max(2_000),
  executionMode: z.enum(["PLAN_ONLY", "EXECUTE_WITH_GATES"]).default("PLAN_ONLY"),
  steps: z.array(ExecutionStepSchema).min(1).max(20),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchAutonomousNlExecutionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["PLANNED", "APPROVED", "EXECUTED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateAutonomousNlExecutionInput = z.infer<typeof CreateAutonomousNlExecutionSchema>;

export interface AutonomousNlExecutionResult {
  readonly naturalLanguagePrompt: string;
  readonly executionMode: "PLAN_ONLY" | "EXECUTE_WITH_GATES";
  readonly stepCount: number;
  readonly topologicalOrder: readonly string[];
  readonly dagAcyclicVerified: boolean;
  readonly approvalGateStepIds: readonly string[];
  readonly planDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F80HandlerDeps {
  readonly repo?: FeatureStateRepository<
    AutonomousNlExecutionRow,
    { readonly stepCount: number; readonly dagAcyclicVerified: boolean }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/** Kahn's algorithm topological sort with cycle & missing-dependency validation. */
export function validateExecutionDag(
  steps: CreateAutonomousNlExecutionInput["steps"],
): { readonly ok: true; readonly order: string[] } | { readonly ok: false; readonly reason: string } {
  const byId = new Map<string, CreateAutonomousNlExecutionInput["steps"][number]>();
  for (const step of steps) {
    if (byId.has(step.stepId)) {
      return { ok: false, reason: `Duplicate stepId '${step.stepId}'` };
    }
    byId.set(step.stepId, step);
  }

  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const step of steps) {
    inDegree.set(step.stepId, 0);
    adjacency.set(step.stepId, []);
  }

  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!byId.has(dep)) {
        return { ok: false, reason: `Unknown dependency '${dep}' referenced by '${step.stepId}'` };
      }
      adjacency.get(dep)!.push(step.stepId);
      inDegree.set(step.stepId, (inDegree.get(step.stepId) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const next of adjacency.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length !== steps.length) {
    return { ok: false, reason: "Execution DAG contains a cycle" };
  }
  return { ok: true, order };
}

export function compileAutonomousNlPlan(
  input: CreateAutonomousNlExecutionInput,
  order: readonly string[],
  degraded: boolean,
): AutonomousNlExecutionResult {
  const approvalGateStepIds = input.steps
    .filter((s) => s.requiresApproval)
    .map((s) => s.stepId);
  const planDigestSha256 = sha256Hex(
    `${input.naturalLanguagePrompt}|${input.executionMode}|${order.join(">")}`,
  );
  return {
    naturalLanguagePrompt: input.naturalLanguagePrompt,
    executionMode: input.executionMode,
    stepCount: order.length,
    topologicalOrder: order,
    dagAcyclicVerified: true,
    approvalGateStepIds,
    planDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F80HandlerDeps) {
  return deps?.repo ?? new PrismaAutonomousNlExecutionRepository();
}

function getLedger(deps?: F80HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F80HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: AutonomousNlExecutionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    stepCount: row.stepCount,
    dagAcyclicVerified: row.dagAcyclicVerified,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF80List(
  request: Request,
  deps?: F80HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F80_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F80_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF80Create(
  request: Request,
  deps?: F80HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for autonomous NL execution" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateAutonomousNlExecutionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid autonomous NL execution payload",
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

  const dagCheck = validateExecutionDag(parsed.data.steps);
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
        { error: { code: "NOT_FOUND", message: "Deleted autonomous execution plan cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F80_EVENT_TYPE, F80_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = compileAutonomousNlPlan(parsed.data, dagCheck.order, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "PLANNED";
  const auditChecksum = computeChainedAuditChecksum(
    F80_GENESIS_CHECKSUM,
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
    stepCount: result.stepCount,
    dagAcyclicVerified: result.dagAcyclicVerified,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F80_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F80_EVENT_TYPE, F80_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF80Get(
  request: Request,
  id: string,
  deps?: F80HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Autonomous NL execution not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF80Patch(
  request: Request,
  id: string,
  deps?: F80HandlerDeps,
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

  const parsed = PatchAutonomousNlExecutionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid autonomous NL execution patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Autonomous NL execution not found" } }, 404);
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

  const event = buildCloudEvent(F80_EVENT_TYPE, F80_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF80Delete(
  request: Request,
  id: string,
  deps?: F80HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Autonomous NL execution not found" } }, 404);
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

export async function handleF80Stream(
  request: Request,
  id: string,
  deps?: F80HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Autonomous NL execution not found" } }, 404);
  }

  const event = buildCloudEvent(F80_EVENT_TYPE, F80_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
