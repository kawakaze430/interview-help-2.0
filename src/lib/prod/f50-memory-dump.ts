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
  type PostInterviewMemoryDumpRow,
  PrismaPostInterviewMemoryDumpRepository,
} from "@/lib/prod/batch10-repositories";

export const F50_FEATURE_CODE = "R06-F50";
export const F50_EVENT_TYPE = "com.vitatalent.r06.post_interview_memory_dump.v1";
export const F50_EVENT_SOURCE = "/api/v2/prod/memory-dump";
export const F50_SLA_MAX_MS = 10_000;
export const F50_DEGRADED_SLA_MS = 500;
const F50_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const QUESTION_CUES: readonly string[] = [
  "asked me",
  "asked about",
  "they asked",
  "interviewer asked",
  "question was",
  "wanted to know",
  "probed on",
  "followed up on",
  "drilled into",
];

const GAP_CUES: readonly string[] = [
  "missed",
  "gap",
  "forgot",
  "struggled",
  "unsure",
  "didn't know",
  "did not know",
  "couldn't",
  "could not",
  "blanked",
  "weak",
  "stumbled",
  "should have",
  "need to review",
  "fuzzy",
  "unclear",
];

const HIGH_SEVERITY_GAP_CUES: readonly string[] = [
  "missed",
  "blanked",
  "didn't know",
  "did not know",
  "couldn't",
  "could not",
  "forgot",
];

export const CreateMemoryDumpSchema = z.object({
  memoTranscript: z.string().trim().min(10).max(12_000),
  durationSec: z.number().int().min(1).max(180),
  roundLabel: z.string().trim().min(1).max(120),
  interviewerName: z.string().trim().min(1).max(120),
  loopId: z.string().trim().min(1).max(128).optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchMemoryDumpSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["STRUCTURED", "DEGRADED_RAW_CAPTURE", "HANDED_OFF", "ARCHIVED"])
    .optional(),
  roundLabel: z.string().trim().min(1).max(120).optional(),
  interviewerName: z.string().trim().min(1).max(120).optional(),
});

export type CreateMemoryDumpInput = z.infer<typeof CreateMemoryDumpSchema>;

export type QuestionCategory =
  | "system_design"
  | "behavioral"
  | "technical"
  | "product"
  | "general";

export interface ExtractedQuestion {
  readonly index: number;
  readonly text: string;
  readonly category: QuestionCategory;
}

export interface IdentifiedGap {
  readonly index: number;
  readonly summary: string;
  readonly severity: "high" | "medium";
}

export interface MemoryDumpResult {
  readonly roundLabel: string;
  readonly interviewerName: string;
  readonly durationSec: number;
  readonly loopId: string | null;
  readonly extractedQuestions: readonly ExtractedQuestion[];
  readonly identifiedGaps: readonly IdentifiedGap[];
  readonly extractedQuestionsCount: number;
  readonly identifiedGapsCount: number;
  readonly loopContinuityTags: readonly string[];
  readonly debriefDigestSha256: string;
  readonly conversionLatencyMs: number;
  readonly slaTargetMs: number;
  readonly slaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F50HandlerDeps {
  readonly repo?: FeatureStateRepository<
    PostInterviewMemoryDumpRow,
    { readonly extractedQuestions: number; readonly identifiedGaps: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function slugifyTag(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

function classifyQuestion(text: string): QuestionCategory {
  const lower = text.toLowerCase();
  if (
    lower.includes("scale") ||
    lower.includes("architect") ||
    lower.includes("sharding") ||
    lower.includes("distributed") ||
    lower.includes("latency") ||
    lower.includes("queue") ||
    lower.includes("cache")
  ) {
    return "system_design";
  }
  if (
    lower.includes("conflict") ||
    lower.includes("disagree") ||
    lower.includes("leadership") ||
    lower.includes("tell me about a time") ||
    lower.includes("stakeholder") ||
    lower.includes("mentor")
  ) {
    return "behavioral";
  }
  if (
    lower.includes("metric") ||
    lower.includes("priorit") ||
    lower.includes("roadmap") ||
    lower.includes("customer") ||
    lower.includes("experiment")
  ) {
    return "product";
  }
  if (
    lower.includes("algorithm") ||
    lower.includes("complexity") ||
    lower.includes("sql") ||
    lower.includes("index") ||
    lower.includes("concurrency") ||
    lower.includes("deadlock") ||
    lower.includes("memory")
  ) {
    return "technical";
  }
  return "general";
}

function splitClauses(transcript: string): string[] {
  return transcript
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
}

function isQuestionClause(clause: string): boolean {
  if (clause.endsWith("?")) return true;
  const lower = clause.toLowerCase();
  return QUESTION_CUES.some((cue) => lower.includes(cue));
}

function isGapClause(clause: string): boolean {
  const lower = clause.toLowerCase();
  return GAP_CUES.some((cue) => lower.includes(cue));
}

function determineGapSeverity(clause: string): "high" | "medium" {
  const lower = clause.toLowerCase();
  return HIGH_SEVERITY_GAP_CUES.some((cue) => lower.includes(cue)) ? "high" : "medium";
}

export function parseMemoryDump(
  tenantId: string,
  input: CreateMemoryDumpInput,
  degraded: boolean,
): MemoryDumpResult {
  const startMs = performance.now();
  const clauses = splitClauses(input.memoTranscript);

  const seenQuestions = new Set<string>();
  const extractedQuestions: ExtractedQuestion[] = [];
  const seenGaps = new Set<string>();
  const identifiedGaps: IdentifiedGap[] = [];

  for (const clause of clauses) {
    const normalized = clause.toLowerCase();
    if (isQuestionClause(clause) && !seenQuestions.has(normalized)) {
      seenQuestions.add(normalized);
      extractedQuestions.push({
        index: extractedQuestions.length + 1,
        text: clause,
        category: degraded ? "general" : classifyQuestion(clause),
      });
    }
    if (isGapClause(clause) && !seenGaps.has(normalized)) {
      seenGaps.add(normalized);
      identifiedGaps.push({
        index: identifiedGaps.length + 1,
        summary: clause,
        severity: degraded ? "medium" : determineGapSeverity(clause),
      });
    }
  }

  const tags = new Set<string>();
  const roundSlug = slugifyTag(input.roundLabel);
  if (roundSlug) tags.add(`round:${roundSlug}`);
  if (input.loopId) tags.add(`loop:${slugifyTag(input.loopId)}`);
  tags.add(identifiedGaps.length > 0 ? "has_gaps" : "no_gaps");
  tags.add(extractedQuestions.length > 0 ? "questions_captured" : "notes_only");
  if (degraded) {
    tags.add("mode:degraded_raw");
  } else {
    for (const q of extractedQuestions) {
      tags.add(`topic:${q.category}`);
    }
  }

  const conversionLatencyMs = Number((performance.now() - startMs).toFixed(2));
  const slaTargetMs = degraded ? F50_DEGRADED_SLA_MS : F50_SLA_MAX_MS;
  const slaMet = conversionLatencyMs < slaTargetMs;

  const debriefDigestSha256 = sha256Hex(
    `${tenantId}:${input.roundLabel}:${input.interviewerName}:${input.durationSec}:${extractedQuestions.length}:${identifiedGaps.length}:${degraded}`,
  );

  return {
    roundLabel: input.roundLabel,
    interviewerName: input.interviewerName,
    durationSec: input.durationSec,
    loopId: input.loopId ?? null,
    extractedQuestions,
    identifiedGaps,
    extractedQuestionsCount: extractedQuestions.length,
    identifiedGapsCount: identifiedGaps.length,
    loopContinuityTags: Array.from(tags),
    debriefDigestSha256,
    conversionLatencyMs,
    slaTargetMs,
    slaMet,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F50HandlerDeps) {
  return deps?.repo ?? new PrismaPostInterviewMemoryDumpRepository();
}

function getLedger(deps?: F50HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F50HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: PostInterviewMemoryDumpRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    extractedQuestions: row.extractedQuestions,
    identifiedGaps: row.identifiedGaps,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF50List(
  request: Request,
  deps?: F50HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F50_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F50_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF50Create(
  request: Request,
  deps?: F50HandlerDeps,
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
          message: "Tenant rate limit exceeded for post-interview memory dump",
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

  const parsed = CreateMemoryDumpSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid memory dump payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted memory dump record cannot be resurrected" } },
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
      F50_EVENT_TYPE,
      F50_EVENT_SOURCE,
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

  const result = parseMemoryDump(auth.principal.tenantId, parsed.data, degraded);
  const status = degraded ? "DEGRADED_RAW_CAPTURE" : "STRUCTURED";
  const auditChecksum = computeChainedAuditChecksum(
    F50_GENESIS_CHECKSUM,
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
    extractedQuestions: result.extractedQuestionsCount,
    identifiedGaps: result.identifiedGapsCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F50_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F50_EVENT_TYPE,
    F50_EVENT_SOURCE,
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

export async function handleF50Get(
  request: Request,
  id: string,
  deps?: F50HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Memory dump record not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF50Patch(
  request: Request,
  id: string,
  deps?: F50HandlerDeps,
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

  const parsed = PatchMemoryDumpSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid memory dump patch payload",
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
      { error: { code: "NOT_FOUND", message: "Memory dump record not found" } },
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
  const existingPayload = existing.payloadJson as Record<string, unknown>;
  const nextPayload = {
    ...existingPayload,
    ...(parsed.data.roundLabel !== undefined ? { roundLabel: parsed.data.roundLabel } : {}),
    ...(parsed.data.interviewerName !== undefined
      ? { interviewerName: parsed.data.interviewerName }
      : {}),
  };
  const nextPayloadHash = computePayloadHash(nextPayload);
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    nextPayloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: nextPayloadHash,
    payloadJson: nextPayload as unknown as Prisma.InputJsonValue,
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
    F50_EVENT_TYPE,
    F50_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF50Delete(
  request: Request,
  id: string,
  deps?: F50HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Memory dump record not found" } },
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

export async function handleF50Stream(
  request: Request,
  id: string,
  deps?: F50HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Memory dump record not found" } },
      404,
    );
  }

  const event = buildCloudEvent(
    F50_EVENT_TYPE,
    F50_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}
