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
  type ExecAmbiguityDrillRow,
  PrismaExecAmbiguityDrillRepository,
} from "@/lib/prod/batch11-repositories";

export const F53_FEATURE_CODE = "R06-F53";
export const F53_EVENT_TYPE = "com.vitatalent.r06.staff_exec_ambiguity_probe_drills.v1";
export const F53_EVENT_SOURCE = "/api/v2/prod/exec-ambiguity-drill";
const F53_GENESIS_CHECKSUM = "0".repeat(64);
export const F53_DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const LevelBandSchema = z.enum(["L6_STAFF", "L7_PRINCIPAL", "DIRECTOR", "VP"]);
export type LevelBand = z.infer<typeof LevelBandSchema>;

export const CreateExecAmbiguityDrillSchema = z.object({
  levelBand: LevelBandSchema,
  promptText: z.string().trim().min(10).max(2000),
  clarifyingQuestions: z.array(z.string().trim().min(5).max(400)).max(20).default([]),
  proposedStrategy: z.string().trim().min(10).max(4000),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchExecAmbiguityDrillSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["EVALUATED", "REVIEWED", "ARCHIVED", "DEGRADED_CACHE"]).optional(),
});

export type CreateExecAmbiguityDrillInput = z.infer<typeof CreateExecAmbiguityDrillSchema>;

export interface ExecAmbiguityDrillResult {
  readonly levelBand: LevelBand;
  readonly promptText: string;
  readonly clarifyingQuestionsCount: number;
  readonly jumpedToSolution: boolean;
  readonly scopingScorePct: number;
  readonly tradeoffScorePct: number;
  readonly alignmentScorePct: number;
  readonly overallScorePct: number;
  readonly followUpProbes: readonly string[];
  readonly rubricChecksumSha256: string;
  readonly degradedSlaMs: number;
  readonly degradedWithinSla: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F53HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ExecAmbiguityDrillRow,
    { readonly levelBand: string; readonly overallScorePct: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const SCOPING_KEYWORDS: readonly string[] = [
  "scope",
  "constraint",
  "metric",
  "success",
  "goal",
  "kpi",
  "sla",
  "timeline",
  "deadline",
  "budget",
  "non-goal",
  "out of scope",
  "assumption",
  "baseline",
];

const TRADEOFF_KEYWORDS: readonly string[] = [
  "trade-off",
  "tradeoff",
  "cost",
  "risk",
  "alternative",
  "option",
  "latency",
  "reliability",
  "debt",
  "buy vs build",
  "defer",
  "mitigate",
  "reversible",
  "blast radius",
];

const ALIGNMENT_KEYWORDS: readonly string[] = [
  "stakeholder",
  "align",
  "org",
  "team",
  "ownership",
  "charter",
  "executive",
  "vp",
  "finance",
  "legal",
  "customer",
  "communication",
  "decision",
  "raci",
  "roadmap",
];

const LEVEL_WEIGHTS: Record<
  LevelBand,
  { readonly scoping: number; readonly tradeoff: number; readonly alignment: number }
> = {
  L6_STAFF: { scoping: 0.4, tradeoff: 0.35, alignment: 0.25 },
  L7_PRINCIPAL: { scoping: 0.35, tradeoff: 0.35, alignment: 0.3 },
  DIRECTOR: { scoping: 0.3, tradeoff: 0.3, alignment: 0.4 },
  VP: { scoping: 0.25, tradeoff: 0.3, alignment: 0.45 },
};

function countKeywordHits(text: string, keywords: readonly string[]): number {
  const lower = text.toLowerCase();
  let hits = 0;
  for (const kw of keywords) {
    if (lower.includes(kw)) hits += 1;
  }
  return hits;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function evaluateExecAmbiguityDrill(
  input: CreateExecAmbiguityDrillInput,
  degraded: boolean,
  elapsedMs: number,
): ExecAmbiguityDrillResult {
  const questions = degraded
    ? input.clarifyingQuestions.slice(0, 5)
    : input.clarifyingQuestions;
  const questionText = questions.join(" ");
  const strategyText = input.proposedStrategy;
  const combinedText = `${questionText} ${strategyText}`;

  const qCount = questions.length;
  const strongQuestionBonus = Math.min(35, qCount * 10);
  const jumpedToSolution = qCount === 0;
  const solutionJumpPenalty = jumpedToSolution ? 20 : qCount === 1 ? 8 : 0;

  const qScopingHits = countKeywordHits(questionText, SCOPING_KEYWORDS);
  const sScopingHits = countKeywordHits(strategyText, SCOPING_KEYWORDS);
  const tradeoffHits = countKeywordHits(combinedText, TRADEOFF_KEYWORDS);
  const alignmentHits = countKeywordHits(combinedText, ALIGNMENT_KEYWORDS);

  const scopingScorePct = clampPct(
    25 + strongQuestionBonus + qScopingHits * 8 + sScopingHits * 5 - solutionJumpPenalty,
  );
  const tradeoffScorePct = clampPct(
    20 + tradeoffHits * 11 + (qCount >= 2 ? 12 : 0) - (jumpedToSolution ? 10 : 0),
  );
  const alignmentScorePct = clampPct(
    20 + alignmentHits * 11 + (qCount >= 2 ? 10 : 0) - (jumpedToSolution ? 10 : 0),
  );

  const weights = LEVEL_WEIGHTS[input.levelBand];
  const overallScorePct = clampPct(
    scopingScorePct * weights.scoping +
      tradeoffScorePct * weights.tradeoff +
      alignmentScorePct * weights.alignment,
  );

  const followUpProbes: string[] = [];
  if (jumpedToSolution) {
    followUpProbes.push(
      "Which 2-3 clarifying questions would you ask to bound constraints and success metrics before proposing a solution?",
    );
  }
  if (scopingScorePct < 75) {
    followUpProbes.push(
      "What explicit non-goals, baseline metrics, and deadline constraints define v1 success vs. v2 deferral?",
    );
  }
  if (tradeoffScorePct < 75) {
    followUpProbes.push(
      "Which alternative did you reject, what is the blast radius if your assumption fails, and is this decision reversible?",
    );
  }
  if (alignmentScorePct < 75) {
    followUpProbes.push(
      `At the ${input.levelBand} level, how will you resolve conflicting priorities across stakeholders and lock decision ownership?`,
    );
  }
  if (followUpProbes.length === 0) {
    followUpProbes.push(
      `How would your ${input.levelBand} roadmap shift if headcount were cut by 30% mid-quarter?`,
    );
  }

  const effectiveProbes = degraded ? followUpProbes.slice(0, 2) : followUpProbes;
  const rubricChecksumSha256 = sha256Hex(
    [
      input.levelBand,
      String(scopingScorePct),
      String(tradeoffScorePct),
      String(alignmentScorePct),
      String(overallScorePct),
      String(qCount),
    ].join("|"),
  );

  return {
    levelBand: input.levelBand,
    promptText: input.promptText,
    clarifyingQuestionsCount: qCount,
    jumpedToSolution,
    scopingScorePct,
    tradeoffScorePct,
    alignmentScorePct,
    overallScorePct,
    followUpProbes: effectiveProbes,
    rubricChecksumSha256,
    degradedSlaMs: F53_DEGRADED_SLA_MS,
    degradedWithinSla: elapsedMs < F53_DEGRADED_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F53HandlerDeps) {
  return deps?.repo ?? new PrismaExecAmbiguityDrillRepository();
}

function getLedger(deps?: F53HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F53HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ExecAmbiguityDrillRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    levelBand: row.levelBand,
    overallScorePct: row.overallScorePct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF53List(
  request: Request,
  deps?: F53HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F53_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F53_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF53Create(
  request: Request,
  deps?: F53HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for ambiguity drill" } },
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

  const parsed = CreateExecAmbiguityDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid exec ambiguity drill payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted exec ambiguity drill cannot be resurrected" } },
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
    const event = buildCloudEvent(F53_EVENT_TYPE, F53_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateExecAmbiguityDrill(parsed.data, degraded, performance.now() - startMs);
  const status = degraded ? "DEGRADED_CACHE" : "EVALUATED";
  const auditChecksum = computeChainedAuditChecksum(
    F53_GENESIS_CHECKSUM,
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
    levelBand: result.levelBand,
    overallScorePct: result.overallScorePct,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F53_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F53_EVENT_TYPE, F53_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF53Get(
  request: Request,
  id: string,
  deps?: F53HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Exec ambiguity drill not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF53Patch(
  request: Request,
  id: string,
  deps?: F53HandlerDeps,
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

  const parsed = PatchExecAmbiguityDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid exec ambiguity drill patch payload",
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
      { error: { code: "NOT_FOUND", message: "Exec ambiguity drill not found" } },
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

  const event = buildCloudEvent(F53_EVENT_TYPE, F53_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF53Delete(
  request: Request,
  id: string,
  deps?: F53HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Exec ambiguity drill not found" } },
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

export async function handleF53Stream(
  request: Request,
  id: string,
  deps?: F53HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Exec ambiguity drill not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F53_EVENT_TYPE, F53_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
