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
  type BehavioralRedFlagAuditRow,
  PrismaBehavioralRedFlagAuditRepository,
} from "@/lib/prod/batch13-repositories";

export const F65_FEATURE_CODE = "R06-F65";
export const F65_EVENT_TYPE = "com.vitatalent.r06.behavioral_red_flag_blame_detector.v1";
export const F65_EVENT_SOURCE = "/api/v2/prod/behavioral-red-flag";
const F65_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const RED_FLAG_CLASSES = [
  "BLAME_SHIFTING",
  "DEFENSIVE_TONE",
  "I_VS_WE_IMBALANCE",
  "VAGUE_OWNERSHIP",
  "NO_METRIC_OUTCOME",
  "UNRESOLVED_CONFLICT",
] as const;

export type RedFlagClass = (typeof RED_FLAG_CLASSES)[number];

export const CreateBehavioralRedFlagSchema = z.object({
  transcript: z.string().trim().min(10).max(12_000),
  questionPrompt: z.string().trim().min(3).max(500).optional(),
  roleLevel: z.enum(["junior", "mid", "senior", "staff", "principal", "manager"]).default("senior"),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchBehavioralRedFlagSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["ANALYZED", "REVIEWED", "COACHED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateBehavioralRedFlagInput = z.infer<typeof CreateBehavioralRedFlagSchema>;

export interface RedFlagFinding {
  readonly span: string;
  readonly redFlagClass: RedFlagClass;
  readonly severity: "high" | "medium";
  readonly startIndex: number;
  readonly endIndex: number;
  readonly coachingFix: string;
}

export interface BehavioralRedFlagResult {
  readonly flaggedCount: number;
  readonly iCount: number;
  readonly weCount: number;
  readonly iToWeRatioPct: number;
  readonly hasMetricOutcome: boolean;
  readonly classesDetected: readonly RedFlagClass[];
  readonly findings: readonly RedFlagFinding[];
  readonly riskLevel: "LOW" | "MODERATE" | "HIGH";
  readonly analysisMode: "full_deterministic" | "degraded_fallback";
  readonly auditDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F65HandlerDeps {
  readonly repo?: FeatureStateRepository<
    BehavioralRedFlagAuditRow,
    { readonly flaggedCount: number; readonly iToWeRatioPct: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

interface PatternRule {
  readonly redFlagClass: RedFlagClass;
  readonly severity: "high" | "medium";
  readonly pattern: RegExp;
  readonly coachingFix: string;
}

const PATTERN_RULES: readonly PatternRule[] = [
  {
    redFlagClass: "BLAME_SHIFTING",
    severity: "high",
    pattern:
      /\b(their fault|they dropped the ball|not my job|product didn't|qa missed|management forced|other team failed|they didn't listen|because of them|they messed up)\b/gi,
    coachingFix:
      "Reframe around your own decision boundary: state the constraint you observed, the action you took to mitigate risk, and how you partnered across teams.",
  },
  {
    redFlagClass: "DEFENSIVE_TONE",
    severity: "medium",
    pattern:
      /\b(to be fair|i had no choice|that's not what i meant|you have to understand|it wasn't my fault|i tried to warn|nothing i could do|obviously)\b/gi,
    coachingFix:
      "Drop defensive qualifiers and open with calm ownership of the tradeoff, what you learned, and what you would change next time.",
  },
  {
    redFlagClass: "VAGUE_OWNERSHIP",
    severity: "medium",
    pattern:
      /\b(we kind of|helped out|was involved in|participated in|assisted with|someone handled|it got fixed|sort of owned)\b/gi,
    coachingFix:
      "Replace passive or hedged phrases with concrete first-person action verbs naming the exact component, decision, or deliverable you personally owned.",
  },
  {
    redFlagClass: "UNRESOLVED_CONFLICT",
    severity: "high",
    pattern:
      /\b(never really resolved|we just moved on|still disagree|agreed to disagree|ended up escalating|stopped talking|left it open|never got aligned)\b/gi,
    coachingFix:
      "Close the STAR arc with explicit resolution: describe the alignment mechanism, final tradeoff accepted by both sides, and the follow-up check.",
  },
];

const FIRST_PERSON_SINGULAR_RE = /\b(i|me|my|mine|myself)\b/gi;
const FIRST_PERSON_PLURAL_RE = /\b(we|us|our|ours|ourselves)\b/gi;
const METRIC_OUTCOME_RE =
  /(\$\s?\d[\d,.]*|\b\d+(?:\.\d+)?\s*(?:%|ms|s|sec|seconds|min|minutes|x|k|m|million|billion|dollars|usd|hours|days)\b)/i;

function extractLeadSpan(text: string, maxLen = 100): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trimEnd();
}

export function analyzeBehavioralRedFlags(
  input: CreateBehavioralRedFlagInput,
  degraded: boolean,
): BehavioralRedFlagResult {
  const transcript = input.transcript;
  const findings: RedFlagFinding[] = [];
  const seenSpanKeys = new Set<string>();

  for (const rule of PATTERN_RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match: RegExpExecArray | null = regex.exec(transcript);
    while (match !== null) {
      const span = match[0];
      const key = `${rule.redFlagClass}:${span.toLowerCase()}`;
      if (!seenSpanKeys.has(key)) {
        seenSpanKeys.add(key);
        findings.push({
          span,
          redFlagClass: rule.redFlagClass,
          severity: rule.severity,
          startIndex: match.index,
          endIndex: match.index + span.length,
          coachingFix: rule.coachingFix,
        });
      }
      if (degraded && findings.length >= 2) break;
      match = regex.exec(transcript);
    }
    if (degraded && findings.length >= 2) break;
  }

  const iMatches = transcript.match(FIRST_PERSON_SINGULAR_RE) ?? [];
  const weMatches = transcript.match(FIRST_PERSON_PLURAL_RE) ?? [];
  const iCount = iMatches.length;
  const weCount = weMatches.length;
  const totalPronouns = iCount + weCount;
  const iToWeRatioPct =
    totalPronouns === 0 ? 0 : Math.round((iCount / totalPronouns) * 100);

  if (totalPronouns >= 3 && (iToWeRatioPct >= 80 || iToWeRatioPct <= 20)) {
    const dominantPronoun = iToWeRatioPct >= 80 ? "I" : "we";
    const span = `${iCount} "I" vs ${weCount} "we" (${iToWeRatioPct}% "I")`;
    findings.push({
      span,
      redFlagClass: "I_VS_WE_IMBALANCE",
      severity: "medium",
      startIndex: 0,
      endIndex: Math.min(transcript.length, 48),
      coachingFix:
        dominantPronoun === "I"
          ? "Balance individual ownership with team credit by naming collaborators, reviewers, or cross-functional partners."
          : "Clarify your personal contribution inside the team effort so interviewers know exactly what you drove.",
    });
  }

  const hasMetricOutcome = METRIC_OUTCOME_RE.test(transcript);
  if (!hasMetricOutcome) {
    const lead = extractLeadSpan(transcript, 80);
    findings.push({
      span: lead,
      redFlagClass: "NO_METRIC_OUTCOME",
      severity: "medium",
      startIndex: 0,
      endIndex: lead.length,
      coachingFix:
        "Anchor the outcome with at least one concrete metric (for example, latency reduction %, revenue impact, incident count, or time saved).",
    });
  }

  const classesDetected = Array.from(
    new Set(findings.map((f) => f.redFlagClass)),
  ).sort() as RedFlagClass[];

  const highCount = findings.filter((f) => f.severity === "high").length;
  const riskLevel: "LOW" | "MODERATE" | "HIGH" =
    highCount >= 1 || findings.length >= 4
      ? "HIGH"
      : findings.length >= 2
        ? "MODERATE"
        : "LOW";

  const auditDigestSha256 = sha256Hex(
    `${input.roleLevel}|${iToWeRatioPct}|${classesDetected.join(",")}|${transcript}`,
  );

  return {
    flaggedCount: findings.length,
    iCount,
    weCount,
    iToWeRatioPct,
    hasMetricOutcome,
    classesDetected,
    findings,
    riskLevel,
    analysisMode: degraded ? "degraded_fallback" : "full_deterministic",
    auditDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F65HandlerDeps) {
  return deps?.repo ?? new PrismaBehavioralRedFlagAuditRepository();
}

function getLedger(deps?: F65HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F65HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: BehavioralRedFlagAuditRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    flaggedCount: row.flaggedCount,
    iToWeRatioPct: row.iToWeRatioPct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF65List(
  request: Request,
  deps?: F65HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F65_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F65_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF65Create(
  request: Request,
  deps?: F65HandlerDeps,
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
          message: "Tenant rate limit exceeded for behavioral red-flag audit",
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

  const parsed = CreateBehavioralRedFlagSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid behavioral red-flag audit payload",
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
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted behavioral red-flag audit cannot be resurrected",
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
      F65_EVENT_TYPE,
      F65_EVENT_SOURCE,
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

  const result = analyzeBehavioralRedFlags(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "ANALYZED";
  const auditChecksum = computeChainedAuditChecksum(
    F65_GENESIS_CHECKSUM,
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
    flaggedCount: result.flaggedCount,
    iToWeRatioPct: result.iToWeRatioPct,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F65_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F65_EVENT_TYPE,
    F65_EVENT_SOURCE,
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

export async function handleF65Get(
  request: Request,
  id: string,
  deps?: F65HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Behavioral red-flag audit not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF65Patch(
  request: Request,
  id: string,
  deps?: F65HandlerDeps,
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

  const parsed = PatchBehavioralRedFlagSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid behavioral red-flag audit patch payload",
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
      { error: { code: "NOT_FOUND", message: "Behavioral red-flag audit not found" } },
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
    F65_EVENT_TYPE,
    F65_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF65Delete(
  request: Request,
  id: string,
  deps?: F65HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Behavioral red-flag audit not found" } },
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

export async function handleF65Stream(
  request: Request,
  id: string,
  deps?: F65HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Behavioral red-flag audit not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F65_EVENT_TYPE, F65_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
