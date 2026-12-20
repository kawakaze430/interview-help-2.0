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
  PrismaRejectionAutopsyRepository,
  type RejectionAutopsyRow,
} from "@/lib/prod/batch14-repositories";

export const F69_FEATURE_CODE = "R06-F69";
export const F69_EVENT_TYPE = "com.vitatalent.r06.failed_interview_root_cause_autopsy.v1";
export const F69_EVENT_SOURCE = "/api/v2/prod/rejection-autopsy";
const F69_GENESIS_CHECKSUM = "0".repeat(64);
const MIN_LINKED_GAPS = 3;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const InterviewStageSchema = z.enum([
  "RECRUITER_SCREEN",
  "TECH_SCREEN",
  "SYSTEM_DESIGN",
  "ONSITE_LOOP",
  "HIRING_MANAGER",
  "FINAL_PANEL",
]);

export const CreateRejectionAutopsySchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  stageReached: InterviewStageSchema,
  rejectionFeedback: z.string().trim().min(10).max(4000),
  debriefNotes: z.array(z.string().trim().min(3).max(1000)).min(1).max(20),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchRejectionAutopsySchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["SYNTHESIZED", "DRILLS_ASSIGNED", "REVIEWED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateRejectionAutopsyInput = z.infer<typeof CreateRejectionAutopsySchema>;
export type InterviewStage = z.infer<typeof InterviewStageSchema>;

export interface RootCauseGap {
  readonly gapId: string;
  readonly category: string;
  readonly severity: "HIGH" | "MEDIUM";
  readonly evidenceSource: "REJECTION_FEEDBACK" | "DEBRIEF_NOTES" | "STAGE_BASELINE";
  readonly summary: string;
}

export interface Sm2RecoveryDrill {
  readonly drillId: string;
  readonly gapCategory: string;
  readonly initialIntervalDays: number;
  readonly easeFactor: number;
  readonly repetitions: number;
  readonly drillPrompt: string;
}

export interface RejectionAutopsyResult {
  readonly companyName: string;
  readonly stageReached: InterviewStage;
  readonly linkedGapsCount: number;
  readonly recoveryDrillsCount: number;
  readonly gaps: readonly RootCauseGap[];
  readonly recoveryDrills: readonly Sm2RecoveryDrill[];
  readonly autopsyDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F69HandlerDeps {
  readonly repo?: FeatureStateRepository<
    RejectionAutopsyRow,
    { readonly linkedGapsCount: number; readonly recoveryDrillsCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

interface GapRule {
  readonly category: string;
  readonly keywords: readonly string[];
  readonly severity: "HIGH" | "MEDIUM";
  readonly summary: string;
  readonly initialIntervalDays: number;
  readonly drillPrompt: string;
}

const GAP_RULES: readonly GapRule[] = [
  {
    category: "SYSTEM_DESIGN_SCALING",
    keywords: ["scale", "scalability", "throughput", "latency", "partition", "sharding", "cache", "distributed"],
    severity: "HIGH",
    summary: "Insufficient depth on horizontal scaling, bottleneck isolation, and latency budgets.",
    initialIntervalDays: 1,
    drillPrompt:
      "Design a 100k RPS write path with explicit sharding keys, backpressure limits, and p99 latency targets in 15 minutes.",
  },
  {
    category: "METRIC_QUANTIFICATION",
    keywords: ["metric", "impact", "number", "quantif", "kpi", "outcome", "measurable", "result"],
    severity: "HIGH",
    summary: "Past project impact lacked quantified before/after metrics and business KPIs.",
    initialIntervalDays: 1,
    drillPrompt:
      "Rewrite 3 project stories with explicit baseline, target KPI, measurement method, and verified percentage delta.",
  },
  {
    category: "CONCURRENCY_EDGE_CASES",
    keywords: ["edge case", "race", "concurrency", "deadlock", "idempoten", "retry", "failure", "consistency"],
    severity: "HIGH",
    summary: "Missed concurrency hazards, idempotency boundaries, or partial-failure edge cases.",
    initialIntervalDays: 2,
    drillPrompt:
      "Walk through a dual-write race condition and derive an idempotent recovery protocol with exact retry backoff bounds.",
  },
  {
    category: "BEHAVIORAL_STAR_DEPTH",
    keywords: ["star", "conflict", "ownership", "leadership", "stakeholder", "alignment", "influence"],
    severity: "MEDIUM",
    summary: "Behavioral answers under-indexed on personal decision ownership and stakeholder trade-offs.",
    initialIntervalDays: 2,
    drillPrompt:
      "Record a 2-minute STAR answer focused solely on the decision you owned, the alternative you rejected, and the outcome.",
  },
  {
    category: "COMMUNICATION_CLARITY",
    keywords: ["clarity", "ramble", "concise", "structure", "rambling", "verbose", "articulate", "unclear"],
    severity: "MEDIUM",
    summary: "Responses lacked upfront framing and drifted before answering the core question.",
    initialIntervalDays: 1,
    drillPrompt:
      "Answer 3 technical prompts using the 30-second headline-first rule before expanding into supporting detail.",
  },
  {
    category: "API_DATA_MODELING",
    keywords: ["schema", "database", "index", "sql", "contract", "api", "pagination", "normalization"],
    severity: "MEDIUM",
    summary: "Data-model schema choices and API contract evolution trade-offs needed sharper rigor.",
    initialIntervalDays: 3,
    drillPrompt:
      "Specify a versioned REST schema with composite indexes, cursor pagination, and zero-downtime migration steps.",
  },
];

const STAGE_BASELINES: Record<InterviewStage, readonly string[]> = {
  RECRUITER_SCREEN: ["METRIC_QUANTIFICATION", "COMMUNICATION_CLARITY", "BEHAVIORAL_STAR_DEPTH"],
  TECH_SCREEN: ["CONCURRENCY_EDGE_CASES", "COMMUNICATION_CLARITY", "API_DATA_MODELING"],
  SYSTEM_DESIGN: ["SYSTEM_DESIGN_SCALING", "API_DATA_MODELING", "CONCURRENCY_EDGE_CASES"],
  ONSITE_LOOP: ["SYSTEM_DESIGN_SCALING", "CONCURRENCY_EDGE_CASES", "BEHAVIORAL_STAR_DEPTH"],
  HIRING_MANAGER: ["BEHAVIORAL_STAR_DEPTH", "METRIC_QUANTIFICATION", "COMMUNICATION_CLARITY"],
  FINAL_PANEL: ["METRIC_QUANTIFICATION", "BEHAVIORAL_STAR_DEPTH", "SYSTEM_DESIGN_SCALING"],
};

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function findRuleByCategory(category: string): GapRule {
  return GAP_RULES.find((r) => r.category === category) ?? GAP_RULES[0]!;
}

export function synthesizeRejectionAutopsy(
  input: CreateRejectionAutopsyInput,
  degraded: boolean,
): RejectionAutopsyResult {
  const feedbackLower = input.rejectionFeedback.toLowerCase();
  const debriefLower = input.debriefNotes.join(" ").toLowerCase();

  const gaps: RootCauseGap[] = [];
  const usedCategories = new Set<string>();

  if (!degraded) {
    for (const rule of GAP_RULES) {
      const inFeedback = rule.keywords.some((kw) => feedbackLower.includes(kw));
      const inDebrief = rule.keywords.some((kw) => debriefLower.includes(kw));
      if (!inFeedback && !inDebrief) continue;

      usedCategories.add(rule.category);
      gaps.push({
        gapId: `gap-${sha256Hex(`${input.companyName}|${rule.category}`).slice(0, 10)}`,
        category: rule.category,
        severity: rule.severity,
        evidenceSource: inFeedback ? "REJECTION_FEEDBACK" : "DEBRIEF_NOTES",
        summary: rule.summary,
      });
    }
  }

  for (const fallbackCategory of STAGE_BASELINES[input.stageReached]) {
    if (gaps.length >= MIN_LINKED_GAPS) break;
    if (usedCategories.has(fallbackCategory)) continue;
    const rule = findRuleByCategory(fallbackCategory);
    usedCategories.add(rule.category);
    gaps.push({
      gapId: `gap-${sha256Hex(`${input.companyName}|${rule.category}|baseline`).slice(0, 10)}`,
      category: rule.category,
      severity: rule.severity,
      evidenceSource: "STAGE_BASELINE",
      summary: rule.summary,
    });
  }

  const recoveryDrills: Sm2RecoveryDrill[] = gaps.map((gap, index) => {
    const rule = findRuleByCategory(gap.category);
    const drillHash = sha256Hex(`${input.companyName}|${gap.gapId}|${index}`).slice(0, 10);
    return {
      drillId: `sm2-${drillHash}`,
      gapCategory: gap.category,
      initialIntervalDays: degraded ? 1 : rule.initialIntervalDays,
      easeFactor: 2.5,
      repetitions: 0,
      drillPrompt: rule.drillPrompt,
    };
  });

  const autopsyDigestSha256 = sha256Hex(
    `${input.companyName}|${input.stageReached}|${gaps.map((g) => g.category).join(",")}|${recoveryDrills.map((d) => d.drillId).join(",")}`,
  );

  return {
    companyName: input.companyName,
    stageReached: input.stageReached,
    linkedGapsCount: gaps.length,
    recoveryDrillsCount: recoveryDrills.length,
    gaps,
    recoveryDrills,
    autopsyDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F69HandlerDeps) {
  return deps?.repo ?? new PrismaRejectionAutopsyRepository();
}

function getLedger(deps?: F69HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F69HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: RejectionAutopsyRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    linkedGapsCount: row.linkedGapsCount,
    recoveryDrillsCount: row.recoveryDrillsCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF69List(
  request: Request,
  deps?: F69HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F69_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F69_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF69Create(
  request: Request,
  deps?: F69HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for rejection autopsy" } },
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

  const parsed = CreateRejectionAutopsySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid rejection autopsy payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted rejection autopsy cannot be resurrected" } },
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
    const event = buildCloudEvent(F69_EVENT_TYPE, F69_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = synthesizeRejectionAutopsy(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "DRILLS_ASSIGNED";
  const auditChecksum = computeChainedAuditChecksum(
    F69_GENESIS_CHECKSUM,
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
    linkedGapsCount: result.linkedGapsCount,
    recoveryDrillsCount: result.recoveryDrillsCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F69_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F69_EVENT_TYPE, F69_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF69Get(
  request: Request,
  id: string,
  deps?: F69HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Rejection autopsy not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF69Patch(
  request: Request,
  id: string,
  deps?: F69HandlerDeps,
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

  const parsed = PatchRejectionAutopsySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid rejection autopsy patch payload",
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
      { error: { code: "NOT_FOUND", message: "Rejection autopsy not found" } },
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

  const event = buildCloudEvent(F69_EVENT_TYPE, F69_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF69Delete(
  request: Request,
  id: string,
  deps?: F69HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Rejection autopsy not found" } },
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

export async function handleF69Stream(
  request: Request,
  id: string,
  deps?: F69HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Rejection autopsy not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F69_EVENT_TYPE, F69_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
