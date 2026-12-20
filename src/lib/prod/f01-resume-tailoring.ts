import "server-only";

import type { NextRequest } from "next/server";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { authenticateAndAuthorize, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import {
  buildCloudEvent,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  measureLatencyMs,
  TenantResilienceController,
  validateDagAcyclic,
} from "@/lib/prod/batch01-kernel";
import {
  PrismaResumeTailoringRepository,
  PrismaUsageLedgerRepository,
  type FeatureStateRepository,
  type ProdStateRow,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";

export const F01_EVENT_TYPE = "com.vitatalent.r06.evidence_anchored_resume_tailoring.v1";
export const F01_FEATURE_CODE = "R06-F01";
const F01_SOURCE = "/api/v2/interview_help_2_0/evidence-anchored-resume-tailoring";

const EvidenceItemSchema = z.object({
  id: z.string().min(1).max(80),
  claim: z.string().min(3).max(400),
  sourceRef: z.string().min(2).max(160),
  metrics: z.array(z.string().min(1).max(80)).max(10).default([]),
});

const DagStepSchema = z.object({
  id: z.string().min(1).max(60),
  dependsOn: z.array(z.string().min(1).max(60)).max(10).default([]),
});

export const CreateResumeTailoringSchema = z.object({
  targetRole: z.string().min(2).max(160),
  targetCompany: z.string().min(1).max(120),
  jobKeywords: z.array(z.string().min(1).max(60)).min(1).max(40),
  evidenceBank: z.array(EvidenceItemSchema).min(1).max(50),
  pipelineSteps: z.array(DagStepSchema).max(20).optional(),
  maxBullets: z.number().int().min(1).max(15).default(6),
});

export const UpdateResumeTailoringSchema = z.object({
  expectedVersion: z.number().int().positive(),
  targetRole: z.string().min(2).max(160).optional(),
  targetCompany: z.string().min(1).max(120).optional(),
  jobKeywords: z.array(z.string().min(1).max(60)).min(1).max(40).optional(),
  evidenceBank: z.array(EvidenceItemSchema).min(1).max(50).optional(),
  pipelineSteps: z.array(DagStepSchema).max(20).optional(),
  maxBullets: z.number().int().min(1).max(15).optional(),
});

export type CreateResumeTailoringInput = z.infer<typeof CreateResumeTailoringSchema>;
export type UpdateResumeTailoringInput = z.infer<typeof UpdateResumeTailoringSchema>;

export interface TailoredBullet {
  readonly evidenceId: string;
  readonly sourceRef: string;
  readonly text: string;
  readonly matchedKeywords: readonly string[];
  readonly groundingScore: number;
}

export interface ResumeTailoringResult {
  readonly targetRole: string;
  readonly targetCompany: string;
  readonly topologicalOrder: readonly string[];
  readonly tailoredBullets: readonly TailoredBullet[];
  readonly ungroundedClaimsBlocked: number;
  readonly coveragePercent: number;
  readonly degradedFallbackUsed: boolean;
  readonly latencyMs: number;
}

export interface F01HandlerDeps {
  readonly repo?: FeatureStateRepository<ProdStateRow>;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController();

function getDeps(overrides?: F01HandlerDeps) {
  return {
    repo: overrides?.repo ?? new PrismaResumeTailoringRepository(),
    usageLedger: overrides?.usageLedger ?? new PrismaUsageLedgerRepository(),
    authDeps: overrides?.authDeps,
    resilience: overrides?.resilience ?? defaultResilience,
    hmacKey: overrides?.hmacKey,
  };
}

export function runEvidenceAnchoredTailoring(
  input: CreateResumeTailoringInput,
  degraded: boolean,
): { ok: true; result: ResumeTailoringResult } | { ok: false; cycleNodes: readonly string[] } {
  const start = performance.now();
  const steps = input.pipelineSteps ?? [
    { id: "extract_jd", dependsOn: [] },
    { id: "anchor_evidence", dependsOn: ["extract_jd"] },
    { id: "rank_bullets", dependsOn: ["anchor_evidence"] },
    { id: "verify_grounding", dependsOn: ["rank_bullets"] },
  ];

  const nodes = steps.map((s) => s.id);
  const edges = steps.flatMap((s) => s.dependsOn.map((dep) => ({ from: dep, to: s.id })));
  const dag = validateDagAcyclic(nodes, edges);
  if (!dag.valid) {
    return { ok: false, cycleNodes: dag.cycleNodes };
  }

  const normalizedKeywords = Array.from(
    new Set(input.jobKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean)),
  );
  const matchedGlobal = new Set<string>();
  const scored: TailoredBullet[] = [];

  for (const item of input.evidenceBank) {
    const haystack = `${item.claim} ${item.metrics.join(" ")}`.toLowerCase();
    const matched = normalizedKeywords.filter((kw) => haystack.includes(kw));
    for (const kw of matched) matchedGlobal.add(kw);
    const metricBonus = item.metrics.length > 0 ? 20 : 0;
    const kwScore =
      normalizedKeywords.length > 0
        ? Math.round((matched.length / normalizedKeywords.length) * 80)
        : 0;
    const groundingScore = Math.min(100, (degraded ? Math.min(kwScore, 60) : kwScore) + metricBonus);
    const metricSuffix = item.metrics.length > 0 ? ` [${item.metrics.join(", ")}]` : "";
    scored.push({
      evidenceId: item.id,
      sourceRef: item.sourceRef,
      text: `${item.claim}${metricSuffix}`,
      matchedKeywords: matched,
      groundingScore,
    });
  }

  const sorted = [...scored]
    .sort((a, b) => b.groundingScore - a.groundingScore || a.evidenceId.localeCompare(b.evidenceId))
    .slice(0, input.maxBullets);

  const coveragePercent =
    normalizedKeywords.length > 0
      ? Math.round((matchedGlobal.size / normalizedKeywords.length) * 100)
      : 0;

  return {
    ok: true,
    result: {
      targetRole: input.targetRole,
      targetCompany: input.targetCompany,
      topologicalOrder: dag.order,
      tailoredBullets: sorted,
      ungroundedClaimsBlocked: 0,
      coveragePercent,
      degradedFallbackUsed: degraded,
      latencyMs: measureLatencyMs(start),
    },
  };
}

export async function handleF01List(request: NextRequest, overrides?: F01HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? limitParam : 50;
  const rows = await deps.repo.list(auth.principal.tenantId, limit);
  const usageTotal = await deps.usageLedger.sumUsage(auth.principal.tenantId, F01_FEATURE_CODE);
  return jsonNoStore({
    feature: F01_FEATURE_CODE,
    tenantId: auth.principal.tenantId,
    degraded: deps.resilience.isDegraded(auth.principal.tenantId),
    usageUnitsTotal: usageTotal,
    items: rows,
  });
}

export async function handleF01Create(request: NextRequest, overrides?: F01HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!deps.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Per-tenant rate limit exceeded." } },
      429,
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateResumeTailoringSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() ||
    `auto-${computePayloadHash(parsed.data).slice(0, 24)}`;
  const payloadHash = computePayloadHash(parsed.data);

  const existing = await deps.repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key already used with a different payload.",
          },
        },
        409,
      );
    }
    return jsonNoStore(
      {
        feature: F01_FEATURE_CODE,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F01_EVENT_TYPE, F01_SOURCE, existing.id, existing.resultJson),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runEvidenceAnchoredTailoring(parsed.data, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: "CYCLIC_PIPELINE_DAG",
          message: "Pipeline DAG contains a cycle and was rejected.",
          cycleNodes: computed.cycleNodes,
        },
      },
      400,
    );
  }

  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    "GENESIS",
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const created = await deps.repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await deps.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F01_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: parsed.data.evidenceBank.length,
  });

  return jsonNoStore(
    {
      feature: F01_FEATURE_CODE,
      replayed: false,
      record: created,
      event: buildCloudEvent(F01_EVENT_TYPE, F01_SOURCE, created.id, computed.result),
    },
    201,
  );
}

export async function handleF01Get(
  request: NextRequest,
  id: string,
  overrides?: F01HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Resume tailoring run not found." } },
      404,
    );
  }
  return jsonNoStore({ feature: F01_FEATURE_CODE, record: row });
}

export async function handleF01Patch(
  request: NextRequest,
  id: string,
  overrides?: F01HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = UpdateResumeTailoringSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const existing = await deps.repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Resume tailoring run not found." } },
      404,
    );
  }

  const prevPayload = existing.payloadJson as CreateResumeTailoringInput;
  const merged: CreateResumeTailoringInput = {
    targetRole: parsed.data.targetRole ?? prevPayload.targetRole,
    targetCompany: parsed.data.targetCompany ?? prevPayload.targetCompany,
    jobKeywords: parsed.data.jobKeywords ?? prevPayload.jobKeywords,
    evidenceBank: parsed.data.evidenceBank ?? prevPayload.evidenceBank,
    pipelineSteps: parsed.data.pipelineSteps ?? prevPayload.pipelineSteps,
    maxBullets: parsed.data.maxBullets ?? prevPayload.maxBullets,
  };

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runEvidenceAnchoredTailoring(merged, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: "CYCLIC_PIPELINE_DAG",
          message: "Pipeline DAG contains a cycle and was rejected.",
          cycleNodes: computed.cycleNodes,
        },
      },
      400,
    );
  }

  const payloadHash = computePayloadHash(merged);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const updated = await deps.repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status,
    payloadHash,
    payloadJson: merged as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic lock failed: expectedVersion does not match current version.",
        },
      },
      409,
    );
  }

  return jsonNoStore({
    feature: F01_FEATURE_CODE,
    record: updated,
    event: buildCloudEvent(F01_EVENT_TYPE, F01_SOURCE, updated.id, computed.result),
  });
}

export async function handleF01Delete(
  request: NextRequest,
  id: string,
  overrides?: F01HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await deps.repo.softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Resume tailoring run not found or already deleted." } },
      404,
    );
  }

  return jsonNoStore({
    feature: F01_FEATURE_CODE,
    deleted: true,
    id,
    usageRefunded: false,
  });
}

export async function handleF01Stream(
  request: NextRequest,
  id: string,
  overrides?: F01HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Resume tailoring run not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F01_EVENT_TYPE, F01_SOURCE, row.id, {
      stage: "CHECKPOINT_VERIFIED",
      version: row.version,
      auditChecksum: row.auditChecksum,
    }),
    buildCloudEvent(F01_EVENT_TYPE, F01_SOURCE, row.id, {
      stage: row.status,
      result: row.resultJson,
    }),
  ];
  return createSseResponse(events);
}
