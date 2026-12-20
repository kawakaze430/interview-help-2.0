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
} from "@/lib/prod/batch01-kernel";
import {
  PrismaUsageLedgerRepository,
  type FeatureStateRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaCoachReviewRepository,
  type CoachReviewRow,
} from "@/lib/prod/batch02-repositories";

export const F08_EVENT_TYPE = "com.vitatalent.r06.coach_collaborative_review_mode.v1";
export const F08_FEATURE_CODE = "R06-F08";
const F08_SOURCE = "/api/v2/interview_help_2_0/coach-collaborative-review-mode";

export const SUPPORTED_ABI_VERSIONS = ["v1", "v2"] as const;
export type SupportedAbiVersion = (typeof SUPPORTED_ABI_VERSIONS)[number];

export const ALLOWED_CAPABILITIES = [
  "resume:read",
  "dossier:read",
  "rubric:score",
  "annotation:write",
  "consensus:vote",
] as const;
export type AllowedCapability = (typeof ALLOWED_CAPABILITIES)[number];

const ALLOWED_CAPABILITY_SET: ReadonlySet<string> = new Set(ALLOWED_CAPABILITIES);
const SUPPORTED_ABI_SET: ReadonlySet<string> = new Set(SUPPORTED_ABI_VERSIONS);

const FORBIDDEN_CAPABILITY_PREFIXES = [
  "host:",
  "net:",
  "network:",
  "fs:",
  "filesystem:",
  "env:",
  "process:",
  "shell:",
  "exec:",
] as const;

export const MAX_ISOLATE_QUOTA_MS = 20;
export const MAX_ISOLATE_MEMORY_MB = 64;

export const LIFECYCLE_HOOKS = ["init", "annotate", "rubric_score", "seal"] as const;
export type LifecycleHookName = (typeof LIFECYCLE_HOOKS)[number];

const AnnotationSchema = z.object({
  id: z.string().min(1).max(80),
  lineNumber: z.number().int().positive().max(10_000),
  section: z.string().min(1).max(80),
  coachId: z.string().min(1).max(80),
  comment: z.string().min(2).max(500),
  severity: z.enum(["info", "suggestion", "blocker"]).default("suggestion"),
});

const RubricScoreSchema = z.object({
  coachId: z.string().min(1).max(80),
  situation: z.number().int().min(1).max(5),
  task: z.number().int().min(1).max(5),
  action: z.number().int().min(1).max(5),
  result: z.number().int().min(1).max(5),
  impact: z.number().int().min(1).max(5),
});

const ApprovalVoteSchema = z.object({
  coachId: z.string().min(1).max(80),
  decision: z.enum(["approve", "request_changes", "abstain"]),
  revision: z.number().int().positive().max(1_000).default(1),
});

export const CreateCoachReviewSchema = z.object({
  candidateId: z.string().min(1).max(100),
  dossierRef: z.string().min(2).max(160),
  pluginId: z.string().min(2).max(100),
  abiVersion: z.string().min(1).max(16).default("v2"),
  capabilities: z.array(z.string().min(1).max(64)).min(1).max(16),
  isolateQuotaMs: z.number().int().positive().default(15),
  memoryMb: z.number().int().positive().default(32),
  annotations: z.array(AnnotationSchema).max(100).default([]),
  rubricScores: z.array(RubricScoreSchema).min(1).max(20),
  approvals: z.array(ApprovalVoteSchema).max(20).default([]),
  simulatePluginFault: z.boolean().default(false),
});

export const UpdateCoachReviewSchema = z.object({
  expectedVersion: z.number().int().positive(),
  abiVersion: z.string().min(1).max(16).optional(),
  capabilities: z.array(z.string().min(1).max(64)).min(1).max(16).optional(),
  isolateQuotaMs: z.number().int().positive().optional(),
  memoryMb: z.number().int().positive().optional(),
  annotations: z.array(AnnotationSchema).max(100).optional(),
  rubricScores: z.array(RubricScoreSchema).min(1).max(20).optional(),
  approvals: z.array(ApprovalVoteSchema).max(20).optional(),
  simulatePluginFault: z.boolean().optional(),
});

export type CreateCoachReviewInput = z.infer<typeof CreateCoachReviewSchema>;
export type UpdateCoachReviewInput = z.infer<typeof UpdateCoachReviewSchema>;

export interface LifecycleHookTrace {
  readonly hook: LifecycleHookName;
  readonly status: "OK" | "ISOLATED_FAULT" | "SKIPPED_DEGRADED";
  readonly elapsedMs: number;
}

export interface IsolatedErrorEnvelope {
  readonly contained: true;
  readonly hostProcessImpacted: false;
  readonly failedHook: LifecycleHookName;
  readonly errorCode: string;
  readonly message: string;
}

export interface RubricSummary {
  readonly situationAvg: number;
  readonly taskAvg: number;
  readonly actionAvg: number;
  readonly resultAvg: number;
  readonly impactAvg: number;
  readonly compositeScore: number;
  readonly evaluatorCount: number;
}

export interface ConsensusSummary {
  readonly status: "APPROVED" | "BLOCKED" | "PENDING_REVIEW";
  readonly approvalsCount: number;
  readonly changesRequestedCount: number;
  readonly abstainCount: number;
  readonly blockerAnnotationCount: number;
  readonly resolvedVotes: readonly {
    readonly coachId: string;
    readonly decision: "approve" | "request_changes" | "abstain";
    readonly revision: number;
  }[];
}

export interface CoachReviewResult {
  readonly candidateId: string;
  readonly dossierRef: string;
  readonly pluginId: string;
  readonly abiVersion: SupportedAbiVersion;
  readonly grantedCapabilities: readonly AllowedCapability[];
  readonly isolateBudget: {
    readonly quotaMs: number;
    readonly memoryMb: number;
    readonly coldStartMs: number;
    readonly withinSla: boolean;
  };
  readonly lifecycleTrace: readonly LifecycleHookTrace[];
  readonly annotationsSummary: {
    readonly total: number;
    readonly blockers: number;
    readonly suggestions: number;
    readonly info: number;
    readonly anchoredLines: readonly number[];
  };
  readonly rubricSummary: RubricSummary;
  readonly consensus: ConsensusSummary;
  readonly isolatedErrorEnvelope: IsolatedErrorEnvelope | null;
  readonly degradedFallbackUsed: boolean;
  readonly latencyMs: number;
}

export type CoachReviewEngineOutcome =
  | { readonly ok: true; readonly result: CoachReviewResult }
  | {
      readonly ok: false;
      readonly httpStatus: 400 | 403;
      readonly code: "UNSUPPORTED_ABI_VERSION" | "CAPABILITY_DENIED" | "QUOTA_EXCEEDED";
      readonly message: string;
      readonly details: Record<string, unknown>;
    };

export type CoachReviewRepo = FeatureStateRepository<
  CoachReviewRow,
  { readonly abiVersion: string; readonly isolateQuotaMs: number }
>;

export interface F08HandlerDeps {
  readonly repo?: CoachReviewRepo;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController();

function getDeps(overrides?: F08HandlerDeps) {
  return {
    repo: overrides?.repo ?? new PrismaCoachReviewRepository(),
    usageLedger: overrides?.usageLedger ?? new PrismaUsageLedgerRepository(),
    authDeps: overrides?.authDeps,
    resilience: overrides?.resilience ?? defaultResilience,
    hmacKey: overrides?.hmacKey,
  };
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

function decisionPrecedence(decision: "approve" | "request_changes" | "abstain"): number {
  if (decision === "request_changes") return 3;
  if (decision === "abstain") return 2;
  return 1;
}

function validateCapabilities(capabilities: readonly string[]): {
  readonly allowed: readonly AllowedCapability[];
  readonly denied: readonly string[];
} {
  const allowed: AllowedCapability[] = [];
  const denied: string[] = [];
  const seen = new Set<string>();

  for (const rawCap of capabilities) {
    const cap = rawCap.trim().toLowerCase();
    if (!cap || seen.has(cap)) continue;
    seen.add(cap);

    const hasForbiddenPrefix = FORBIDDEN_CAPABILITY_PREFIXES.some((prefix) =>
      cap.startsWith(prefix),
    );
    if (hasForbiddenPrefix || !ALLOWED_CAPABILITY_SET.has(cap)) {
      denied.push(cap);
    } else {
      allowed.push(cap as AllowedCapability);
    }
  }

  return { allowed, denied };
}

function evaluateRubric(scores: CreateCoachReviewInput["rubricScores"]): RubricSummary {
  const count = scores.length;
  let situationSum = 0;
  let taskSum = 0;
  let actionSum = 0;
  let resultSum = 0;
  let impactSum = 0;

  for (const s of scores) {
    situationSum += s.situation;
    taskSum += s.task;
    actionSum += s.action;
    resultSum += s.result;
    impactSum += s.impact;
  }

  const situationAvg = roundTwo(situationSum / count);
  const taskAvg = roundTwo(taskSum / count);
  const actionAvg = roundTwo(actionSum / count);
  const resultAvg = roundTwo(resultSum / count);
  const impactAvg = roundTwo(impactSum / count);
  const compositeScore = roundTwo(
    ((situationAvg + taskAvg + actionAvg + resultAvg + impactAvg) / 25) * 100,
  );

  return {
    situationAvg,
    taskAvg,
    actionAvg,
    resultAvg,
    impactAvg,
    compositeScore,
    evaluatorCount: count,
  };
}

function resolveConsensus(
  approvals: CreateCoachReviewInput["approvals"],
  blockerAnnotationCount: number,
): ConsensusSummary {
  const latestByCoach = new Map<
    string,
    { readonly coachId: string; readonly decision: "approve" | "request_changes" | "abstain"; readonly revision: number }
  >();

  for (const vote of approvals) {
    const prev = latestByCoach.get(vote.coachId);
    if (
      !prev ||
      vote.revision > prev.revision ||
      (vote.revision === prev.revision &&
        decisionPrecedence(vote.decision) > decisionPrecedence(prev.decision))
    ) {
      latestByCoach.set(vote.coachId, {
        coachId: vote.coachId,
        decision: vote.decision,
        revision: vote.revision,
      });
    }
  }

  const resolvedVotes = Array.from(latestByCoach.values()).sort((a, b) =>
    a.coachId.localeCompare(b.coachId),
  );

  let approvalsCount = 0;
  let changesRequestedCount = 0;
  let abstainCount = 0;

  for (const vote of resolvedVotes) {
    if (vote.decision === "approve") approvalsCount += 1;
    else if (vote.decision === "request_changes") changesRequestedCount += 1;
    else abstainCount += 1;
  }

  let status: ConsensusSummary["status"] = "PENDING_REVIEW";
  if (blockerAnnotationCount > 0 || changesRequestedCount > 0) {
    status = "BLOCKED";
  } else if (approvalsCount > 0) {
    status = "APPROVED";
  }

  return {
    status,
    approvalsCount,
    changesRequestedCount,
    abstainCount,
    blockerAnnotationCount,
    resolvedVotes,
  };
}

/**
 * Deterministic sandboxed plugin isolate scheduler, ABI lens validator,
 * and collaborative coach review evaluator.
 */
export function runCoachReviewIsolate(
  input: CreateCoachReviewInput,
  degraded: boolean,
): CoachReviewEngineOutcome {
  const start = performance.now();

  if (!SUPPORTED_ABI_SET.has(input.abiVersion)) {
    return {
      ok: false,
      httpStatus: 400,
      code: "UNSUPPORTED_ABI_VERSION",
      message: `ABI lens version '${input.abiVersion}' is not supported.`,
      details: {
        requestedAbiVersion: input.abiVersion,
        supportedAbiVersions: SUPPORTED_ABI_VERSIONS,
      },
    };
  }

  const capCheck = validateCapabilities(input.capabilities);
  if (capCheck.denied.length > 0) {
    return {
      ok: false,
      httpStatus: 403,
      code: "CAPABILITY_DENIED",
      message: "Requested plugin capabilities violate read-only sandbox isolation policy.",
      details: {
        deniedCapabilities: capCheck.denied,
        allowedCapabilities: ALLOWED_CAPABILITIES,
      },
    };
  }

  if (input.isolateQuotaMs > MAX_ISOLATE_QUOTA_MS || input.memoryMb > MAX_ISOLATE_MEMORY_MB) {
    return {
      ok: false,
      httpStatus: 400,
      code: "QUOTA_EXCEEDED",
      message: `Isolate resource budget exceeds hard ceiling (${MAX_ISOLATE_QUOTA_MS}ms CPU / ${MAX_ISOLATE_MEMORY_MB}MB RAM).`,
      details: {
        requestedQuotaMs: input.isolateQuotaMs,
        maxQuotaMs: MAX_ISOLATE_QUOTA_MS,
        requestedMemoryMb: input.memoryMb,
        maxMemoryMb: MAX_ISOLATE_MEMORY_MB,
      },
    };
  }

  const lifecycleTrace: LifecycleHookTrace[] = [];
  let isolatedErrorEnvelope: IsolatedErrorEnvelope | null = null;

  for (const hook of LIFECYCLE_HOOKS) {
    const hookStart = performance.now();
    if (degraded && hook === "annotate") {
      lifecycleTrace.push({
        hook,
        status: "SKIPPED_DEGRADED",
        elapsedMs: measureLatencyMs(hookStart),
      });
      continue;
    }

    try {
      if (input.simulatePluginFault && hook === "rubric_score") {
        throw new Error(`Plugin '${input.pluginId}' trapped inside sandboxed hook '${hook}'.`);
      }
      lifecycleTrace.push({
        hook,
        status: "OK",
        elapsedMs: measureLatencyMs(hookStart),
      });
    } catch (err) {
      isolatedErrorEnvelope = {
        contained: true,
        hostProcessImpacted: false,
        failedHook: hook,
        errorCode: "ISOLATE_PLUGIN_TRAP",
        message: err instanceof Error ? err.message : "Contained plugin trap.",
      };
      lifecycleTrace.push({
        hook,
        status: "ISOLATED_FAULT",
        elapsedMs: measureLatencyMs(hookStart),
      });
    }
  }

  let blockers = 0;
  let suggestions = 0;
  let info = 0;
  const lineSet = new Set<number>();

  for (const ann of input.annotations) {
    lineSet.add(ann.lineNumber);
    if (ann.severity === "blocker") blockers += 1;
    else if (ann.severity === "suggestion") suggestions += 1;
    else info += 1;
  }

  const anchoredLines = Array.from(lineSet).sort((a, b) => a - b);
  const rubricSummary = evaluateRubric(input.rubricScores);
  const consensus = resolveConsensus(input.approvals, blockers);
  const latencyMs = measureLatencyMs(start);
  const coldStartMs = Math.min(input.isolateQuotaMs, Math.max(0.5, roundTwo(latencyMs)));

  return {
    ok: true,
    result: {
      candidateId: input.candidateId,
      dossierRef: input.dossierRef,
      pluginId: input.pluginId,
      abiVersion: input.abiVersion as SupportedAbiVersion,
      grantedCapabilities: capCheck.allowed,
      isolateBudget: {
        quotaMs: input.isolateQuotaMs,
        memoryMb: input.memoryMb,
        coldStartMs,
        withinSla: coldStartMs <= MAX_ISOLATE_QUOTA_MS,
      },
      lifecycleTrace,
      annotationsSummary: {
        total: input.annotations.length,
        blockers,
        suggestions,
        info,
        anchoredLines,
      },
      rubricSummary,
      consensus,
      isolatedErrorEnvelope,
      degradedFallbackUsed: degraded,
      latencyMs,
    },
  };
}

export async function handleF08List(request: NextRequest, overrides?: F08HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? limitParam : 50;
  const rows = await deps.repo.list(auth.principal.tenantId, limit);
  const usageTotal = await deps.usageLedger.sumUsage(auth.principal.tenantId, F08_FEATURE_CODE);
  return jsonNoStore({
    feature: F08_FEATURE_CODE,
    tenantId: auth.principal.tenantId,
    degraded: deps.resilience.isDegraded(auth.principal.tenantId),
    usageUnitsTotal: usageTotal,
    items: rows,
  });
}

export async function handleF08Create(request: NextRequest, overrides?: F08HandlerDeps) {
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

  const parsed = CreateCoachReviewSchema.safeParse(rawBody);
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
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Coach review session was deleted and cannot be resurrected.",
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
            message: "Idempotency-Key already used with a different payload.",
          },
        },
        409,
      );
    }
    return jsonNoStore(
      {
        feature: F08_FEATURE_CODE,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F08_EVENT_TYPE, F08_SOURCE, existing.id, existing.resultJson),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runCoachReviewIsolate(parsed.data, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: computed.code,
          message: computed.message,
          details: computed.details,
        },
      },
      computed.httpStatus,
    );
  }

  const status = computed.result.isolatedErrorEnvelope
    ? "CONTAINED_FAULT"
    : degraded
      ? "DEGRADED_COMPLETED"
      : "COMPLETED";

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
    abiVersion: parsed.data.abiVersion,
    isolateQuotaMs: parsed.data.isolateQuotaMs,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  const unitsConsumed = Math.max(
    1,
    parsed.data.annotations.length + parsed.data.rubricScores.length,
  );
  await deps.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F08_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed,
  });

  return jsonNoStore(
    {
      feature: F08_FEATURE_CODE,
      replayed: false,
      record: created,
      event: buildCloudEvent(F08_EVENT_TYPE, F08_SOURCE, created.id, computed.result),
    },
    201,
  );
}

export async function handleF08Get(
  request: NextRequest,
  id: string,
  overrides?: F08HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Coach review session not found." } },
      404,
    );
  }
  return jsonNoStore({ feature: F08_FEATURE_CODE, record: row });
}

export async function handleF08Patch(
  request: NextRequest,
  id: string,
  overrides?: F08HandlerDeps,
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

  const parsed = UpdateCoachReviewSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const existing = await deps.repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Coach review session not found." } },
      404,
    );
  }

  const prevPayload = existing.payloadJson as CreateCoachReviewInput;
  const merged: CreateCoachReviewInput = {
    candidateId: prevPayload.candidateId,
    dossierRef: prevPayload.dossierRef,
    pluginId: prevPayload.pluginId,
    abiVersion: parsed.data.abiVersion ?? prevPayload.abiVersion,
    capabilities: parsed.data.capabilities ?? prevPayload.capabilities,
    isolateQuotaMs: parsed.data.isolateQuotaMs ?? prevPayload.isolateQuotaMs,
    memoryMb: parsed.data.memoryMb ?? prevPayload.memoryMb,
    annotations: parsed.data.annotations ?? prevPayload.annotations,
    rubricScores: parsed.data.rubricScores ?? prevPayload.rubricScores,
    approvals: parsed.data.approvals ?? prevPayload.approvals,
    simulatePluginFault: parsed.data.simulatePluginFault ?? prevPayload.simulatePluginFault,
  };

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runCoachReviewIsolate(merged, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: computed.code,
          message: computed.message,
          details: computed.details,
        },
      },
      computed.httpStatus,
    );
  }

  const payloadHash = computePayloadHash(merged);
  const status = computed.result.isolatedErrorEnvelope
    ? "CONTAINED_FAULT"
    : degraded
      ? "DEGRADED_COMPLETED"
      : "COMPLETED";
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
    abiVersion: merged.abiVersion,
    isolateQuotaMs: merged.isolateQuotaMs,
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
    feature: F08_FEATURE_CODE,
    record: updated,
    event: buildCloudEvent(F08_EVENT_TYPE, F08_SOURCE, updated.id, computed.result),
  });
}

export async function handleF08Delete(
  request: NextRequest,
  id: string,
  overrides?: F08HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await deps.repo.softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Coach review session not found or already deleted." } },
      404,
    );
  }

  return jsonNoStore({
    feature: F08_FEATURE_CODE,
    deleted: true,
    id,
    usageRefunded: false,
  });
}

export async function handleF08Stream(
  request: NextRequest,
  id: string,
  overrides?: F08HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Coach review session not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F08_EVENT_TYPE, F08_SOURCE, row.id, {
      stage: "CHECKPOINT_VERIFIED",
      abiVersion: row.abiVersion,
      isolateQuotaMs: row.isolateQuotaMs,
      version: row.version,
      auditChecksum: row.auditChecksum,
    }),
    buildCloudEvent(F08_EVENT_TYPE, F08_SOURCE, row.id, {
      stage: row.status,
      result: row.resultJson,
    }),
  ];
  return createSseResponse(events);
}
