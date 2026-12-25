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
  measureLatencyMs,
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type OfflineCommuteDrillRow,
  PrismaOfflineCommuteDrillRepository,
} from "@/lib/prod/batch13-repositories";

export const F61_FEATURE_CODE = "R06-F61";
export const F61_EVENT_TYPE = "com.vitatalent.r06.offline_air_gapped_commute_audio_drills.v1";
export const F61_EVENT_SOURCE = "/api/v2/prod/offline-commute-drills";
const F61_GENESIS_CHECKSUM = "0".repeat(64);
export const F61_TARGET_DURATION_MIN = 30;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "your",
  "about",
  "have",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "would",
  "could",
  "should",
  "into",
  "they",
  "them",
  "been",
  "will",
]);

const ACTION_VERBS = new Set([
  "built",
  "led",
  "reduced",
  "improved",
  "designed",
  "migrated",
  "shipped",
  "launched",
  "automated",
  "resolved",
  "measured",
  "optimized",
  "implemented",
  "scaled",
  "verified",
]);

const OfflinePromptSchema = z.object({
  promptId: z.string().trim().min(1).max(64),
  question: z.string().trim().min(5).max(500),
  transcriptAnswer: z.string().trim().min(1).max(4000),
});

export const CreateOfflineCommuteDrillSchema = z
  .object({
    track: z.string().trim().min(2).max(120),
    durationMin: z.number().int().min(5).max(120).default(F61_TARGET_DURATION_MIN),
    prompts: z.array(OfflinePromptSchema).min(1).max(60),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < data.prompts.length; i += 1) {
      const promptId = data.prompts[i]!.promptId;
      if (seen.has(promptId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["prompts", i, "promptId"],
          message: `Duplicate promptId "${promptId}" is not permitted`,
        });
      }
      seen.add(promptId);
    }
  });

export const PatchOfflineCommuteDrillSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["QUEUED", "SYNCED", "COMPLETED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateOfflineCommuteDrillInput = z.infer<typeof CreateOfflineCommuteDrillSchema>;

export interface OfflinePromptScore {
  readonly promptId: string;
  readonly score: number;
  readonly band: "strong" | "adequate" | "needs_depth";
  readonly wordCount: number;
  readonly keywordCoveragePct: number;
  readonly quantified: boolean;
  readonly promptDigestSha256: string;
}

export interface OfflineCommuteDrillResult {
  readonly track: string;
  readonly durationMin: number;
  readonly queuedPromptsCount: number;
  readonly offlineCapable: true;
  readonly autoSyncReady: true;
  readonly syncChecksumSha256: string;
  readonly averageScore: number;
  readonly promptScores: readonly OfflinePromptScore[];
  readonly degradedFallbackUsed: boolean;
}

export interface F61HandlerDeps {
  readonly repo?: FeatureStateRepository<
    OfflineCommuteDrillRow,
    { readonly durationMin: number; readonly queuedPromptsCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
}

export function computeSyncChecksumSha256(
  input: Pick<CreateOfflineCommuteDrillInput, "track" | "durationMin" | "prompts">,
): string {
  return sha256Hex(
    canonicalJson({
      track: input.track,
      durationMin: input.durationMin,
      prompts: input.prompts.map((p) => ({
        promptId: p.promptId,
        question: p.question,
        transcriptAnswer: p.transcriptAnswer,
      })),
    }),
  );
}

export function scoreOfflineCommuteDrill(
  input: CreateOfflineCommuteDrillInput,
  degraded: boolean,
): OfflineCommuteDrillResult {
  const promptScores: OfflinePromptScore[] = input.prompts.map((prompt) => {
    const qTokens = new Set(tokenize(prompt.question));
    const aTokensList = tokenize(prompt.transcriptAnswer);
    const aTokens = new Set(aTokensList);
    const wordCount = prompt.transcriptAnswer.trim().split(/\s+/).filter(Boolean).length;

    let overlap = 0;
    for (const qt of qTokens) {
      if (aTokens.has(qt)) overlap += 1;
    }
    const keywordCoveragePct =
      qTokens.size === 0 ? 100 : Math.round((overlap / qTokens.size) * 100);
    const quantified = /\d+(%|\+|ms|s|x|k|m)?/i.test(prompt.transcriptAnswer);
    let hasActionVerb = false;
    for (const at of aTokens) {
      if (ACTION_VERBS.has(at)) {
        hasActionVerb = true;
        break;
      }
    }

    const baseCoverage = Math.round(keywordCoveragePct * 0.45);
    const depthPoints = Math.min(30, Math.round((wordCount / 35) * 30));
    const bonusPoints = degraded ? 0 : (quantified ? 15 : 0) + (hasActionVerb ? 10 : 0);
    const score = Math.min(100, Math.max(0, baseCoverage + depthPoints + bonusPoints));
    const band: OfflinePromptScore["band"] =
      score >= 75 ? "strong" : score >= 50 ? "adequate" : "needs_depth";

    const promptDigestSha256 = sha256Hex(
      canonicalJson({
        promptId: prompt.promptId,
        question: prompt.question,
        transcriptAnswer: prompt.transcriptAnswer,
        score,
      }),
    );

    return {
      promptId: prompt.promptId,
      score,
      band,
      wordCount,
      keywordCoveragePct,
      quantified,
      promptDigestSha256,
    };
  });

  const totalScore = promptScores.reduce((sum, item) => sum + item.score, 0);
  const averageScore =
    promptScores.length === 0 ? 0 : Number((totalScore / promptScores.length).toFixed(2));

  return {
    track: input.track,
    durationMin: input.durationMin,
    queuedPromptsCount: input.prompts.length,
    offlineCapable: true,
    autoSyncReady: true,
    syncChecksumSha256: computeSyncChecksumSha256(input),
    averageScore,
    promptScores,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F61HandlerDeps) {
  return deps?.repo ?? new PrismaOfflineCommuteDrillRepository();
}

function getLedger(deps?: F61HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F61HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: OfflineCommuteDrillRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    durationMin: row.durationMin,
    queuedPromptsCount: row.queuedPromptsCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF61List(
  request: Request,
  deps?: F61HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F61_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F61_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF61Create(
  request: Request,
  deps?: F61HandlerDeps,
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
          message: "Tenant rate limit exceeded for offline commute drills",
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

  const parsed = CreateOfflineCommuteDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid offline commute drill payload",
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
            message: "Deleted offline commute drill cannot be resurrected",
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
      F61_EVENT_TYPE,
      F61_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: measureLatencyMs(startMs),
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

  const result = scoreOfflineCommuteDrill(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "QUEUED";
  const auditChecksum = computeChainedAuditChecksum(
    F61_GENESIS_CHECKSUM,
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
    durationMin: parsed.data.durationMin,
    queuedPromptsCount: parsed.data.prompts.length,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F61_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F61_EVENT_TYPE,
    F61_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );
  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      event,
      latencyMs: measureLatencyMs(startMs),
    },
    201,
  );
}

export async function handleF61Get(
  request: Request,
  id: string,
  deps?: F61HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Offline commute drill not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF61Patch(
  request: Request,
  id: string,
  deps?: F61HandlerDeps,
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

  const parsed = PatchOfflineCommuteDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid offline commute drill patch payload",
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
      { error: { code: "NOT_FOUND", message: "Offline commute drill not found" } },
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
    F61_EVENT_TYPE,
    F61_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF61Delete(
  request: Request,
  id: string,
  deps?: F61HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Offline commute drill not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF61Stream(
  request: Request,
  id: string,
  deps?: F61HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Offline commute drill not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F61_EVENT_TYPE, F61_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
