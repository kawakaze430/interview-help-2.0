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
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type CodeThinkAloudSessionRow,
  PrismaCodeThinkAloudSessionRepository,
} from "@/lib/prod/batch09-repositories";

export const F43_FEATURE_CODE = "R06-F43";
export const F43_EVENT_TYPE = "com.vitatalent.r06.code_think_aloud_clarity_coach.v1";
export const F43_EVENT_SOURCE = "/api/v2/prod/code-think-aloud";
const F43_GENESIS_CHECKSUM = "0".repeat(64);
const F43_ALIGNMENT_TARGET_PCT = 90;
const F43_LATENCY_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const EDGE_CASE_KEYWORDS = [
  "empty",
  "null",
  "overflow",
  "cycle",
  "duplicate",
] as const;

const BIG_O_REGEX = /\bO\s*\([^)]{1,40}\)/gi;

export const CodeCheckpointSchema = z.object({
  timestampSec: z.number().finite().min(0).max(86_400),
  symbolName: z.string().trim().min(1).max(128),
  hasLoopOrRecursion: z.boolean().default(false),
  handlesEdgeCase: z.boolean().default(false),
});

export const TranscriptSegmentSchema = z.object({
  timestampSec: z.number().finite().min(0).max(86_400),
  utterance: z.string().trim().min(1).max(2000),
});

export const CreateCodeThinkAloudSchema = z.object({
  language: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(/^[a-z0-9+#._-]+$/i, "language must be a valid identifier"),
  codeCheckpoints: z.array(CodeCheckpointSchema).min(1).max(200),
  transcriptSegments: z.array(TranscriptSegmentSchema).min(1).max(500),
  alignmentWindowSec: z.number().finite().min(1).max(120).default(15),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCodeThinkAloudSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["ANALYZED", "COACHING_READY", "REVIEWED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateCodeThinkAloudInput = z.infer<typeof CreateCodeThinkAloudSchema>;

export interface CheckpointAlignment {
  readonly timestampSec: number;
  readonly symbolName: string;
  readonly hasLoopOrRecursion: boolean;
  readonly handlesEdgeCase: boolean;
  readonly matchedSegmentCount: number;
  readonly complexityMentions: readonly string[];
  readonly edgeCaseMentions: readonly string[];
  readonly aligned: boolean;
}

export interface CodeThinkAloudResult {
  readonly language: string;
  readonly alignmentScorePct: number;
  readonly alignmentTargetPct: number;
  readonly meetsAlignmentTarget: boolean;
  readonly totalCheckpoints: number;
  readonly alignedCheckpoints: number;
  readonly complexityMentions: readonly string[];
  readonly edgeCaseMentions: readonly string[];
  readonly checkpoints: readonly CheckpointAlignment[];
  readonly coachingHints: readonly string[];
  readonly analysisLatencyMs: number;
  readonly latencySlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F43HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CodeThinkAloudSessionRow,
    { readonly language: string; readonly alignmentScorePct: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function extractComplexityMentions(text: string): string[] {
  const matches = text.match(BIG_O_REGEX) ?? [];
  return Array.from(new Set(matches.map((m) => m.replace(/\s+/g, " ").trim()))).sort();
}

function extractEdgeCaseMentions(text: string): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (const kw of EDGE_CASE_KEYWORDS) {
    const pattern = new RegExp(`\\b${kw}\\b`, "i");
    if (pattern.test(lower)) {
      found.push(kw);
    }
  }
  return found;
}

/**
 * Deterministic AST/diff checkpoint to verbalization alignment engine for R06-F43.
 * Aligns editor checkpoints with transcript segments within `alignmentWindowSec`,
 * detects Big-O complexity (`O(...)`) and edge-case mentions, computes `alignmentScorePct`
 * against the 90% SLA target, and produces actionable coaching hints.
 */
export function evaluateCodeThinkAloud(
  input: CreateCodeThinkAloudInput,
  degraded: boolean,
): CodeThinkAloudResult {
  const start = performance.now();
  const windowSec = input.alignmentWindowSec ?? 15;
  const allComplexity = new Set<string>();
  const allEdgeCases = new Set<string>();
  const hints: string[] = [];
  const alignments: CheckpointAlignment[] = [];
  let alignedCount = 0;

  for (const cp of input.codeCheckpoints) {
    const matchedSegments = input.transcriptSegments.filter(
      (seg) => Math.abs(seg.timestampSec - cp.timestampSec) <= windowSec,
    );
    const windowText = matchedSegments.map((seg) => seg.utterance).join(" ");
    const complexityMentions = degraded ? [] : extractComplexityMentions(windowText);
    const edgeCaseMentions = degraded ? [] : extractEdgeCaseMentions(windowText);

    for (const c of complexityMentions) allComplexity.add(c);
    for (const e of edgeCaseMentions) allEdgeCases.add(e);

    const hasWindowMatch = matchedSegments.length > 0;
    const complexityOk = degraded || !cp.hasLoopOrRecursion || complexityMentions.length > 0;
    const edgeCaseOk = degraded || !cp.handlesEdgeCase || edgeCaseMentions.length > 0;
    const aligned = hasWindowMatch && complexityOk && edgeCaseOk;

    if (aligned) {
      alignedCount += 1;
    } else if (!degraded) {
      if (!hasWindowMatch) {
        hints.push(
          `At ${cp.timestampSec}s (${cp.symbolName}): narrate your design intent while editing so verbalization stays within ${windowSec}s of code changes.`,
        );
      }
      if (!complexityOk) {
        hints.push(
          `At ${cp.timestampSec}s (${cp.symbolName}): explicitly state time/space Big-O complexity (e.g., O(n)) for the loop or recursion.`,
        );
      }
      if (!edgeCaseOk) {
        hints.push(
          `At ${cp.timestampSec}s (${cp.symbolName}): verbalize the edge case handled (empty, null, overflow, cycle, or duplicate).`,
        );
      }
    }

    alignments.push({
      timestampSec: cp.timestampSec,
      symbolName: cp.symbolName,
      hasLoopOrRecursion: cp.hasLoopOrRecursion,
      handlesEdgeCase: cp.handlesEdgeCase,
      matchedSegmentCount: matchedSegments.length,
      complexityMentions,
      edgeCaseMentions,
      aligned,
    });
  }

  if (degraded) {
    hints.push(
      "Degraded fallback mode active: window-based checkpoint alignment completed; full Big-O and edge-case hint analysis deferred.",
    );
  } else if (hints.length === 0) {
    hints.push(
      "Strong think-aloud clarity: all checkpoints aligned with complexity and edge-case verbalization.",
    );
  }

  const totalCheckpoints = input.codeCheckpoints.length;
  const alignmentScorePct = Math.round((alignedCount / totalCheckpoints) * 100);
  const analysisLatencyMs = Number((performance.now() - start).toFixed(3));

  return {
    language: input.language,
    alignmentScorePct,
    alignmentTargetPct: F43_ALIGNMENT_TARGET_PCT,
    meetsAlignmentTarget: alignmentScorePct >= F43_ALIGNMENT_TARGET_PCT,
    totalCheckpoints,
    alignedCheckpoints: alignedCount,
    complexityMentions: Array.from(allComplexity).sort(),
    edgeCaseMentions: Array.from(allEdgeCases).sort(),
    checkpoints: alignments,
    coachingHints: hints,
    analysisLatencyMs,
    latencySlaMet: analysisLatencyMs < F43_LATENCY_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F43HandlerDeps) {
  return deps?.repo ?? new PrismaCodeThinkAloudSessionRepository();
}

function getLedger(deps?: F43HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F43HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CodeThinkAloudSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    language: row.language,
    alignmentScorePct: row.alignmentScorePct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF43List(
  request: Request,
  deps?: F43HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F43_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F43_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF43Create(
  request: Request,
  deps?: F43HandlerDeps,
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
          message: "Tenant rate limit exceeded for code think-aloud analysis",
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

  const parsed = CreateCodeThinkAloudSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid code think-aloud payload",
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
            message: "Deleted code think-aloud session cannot be resurrected",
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
      F43_EVENT_TYPE,
      F43_EVENT_SOURCE,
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

  const result = evaluateCodeThinkAloud(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "ANALYZED";
  const auditChecksum = computeChainedAuditChecksum(
    F43_GENESIS_CHECKSUM,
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
    language: parsed.data.language,
    alignmentScorePct: result.alignmentScorePct,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F43_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.totalCheckpoints),
  });

  const event = buildCloudEvent(
    F43_EVENT_TYPE,
    F43_EVENT_SOURCE,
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

export async function handleF43Get(
  request: Request,
  id: string,
  deps?: F43HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Code think-aloud session not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF43Patch(
  request: Request,
  id: string,
  deps?: F43HandlerDeps,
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

  const parsed = PatchCodeThinkAloudSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid code think-aloud patch payload",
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
      { error: { code: "NOT_FOUND", message: "Code think-aloud session not found" } },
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
    F43_EVENT_TYPE,
    F43_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF43Delete(
  request: Request,
  id: string,
  deps?: F43HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Code think-aloud session not found" } },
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

export async function handleF43Stream(
  request: Request,
  id: string,
  deps?: F43HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Code think-aloud session not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F43_EVENT_TYPE, F43_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
