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
  type AsyncVideoBoothRow,
  PrismaAsyncVideoBoothRepository,
} from "@/lib/prod/batch15-repositories";

export const F73_FEATURE_CODE = "R06-F73";
export const F73_EVENT_TYPE = "com.vitatalent.r06.async_one_way_video_screen_booth.v1";
export const F73_EVENT_SOURCE = "/api/v2/prod/async-video-booth";
const F73_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const FILLER_WORDS = new Set(["um", "uh", "like", "basically", "actually", "literally", "just"]);
const STRUCTURE_MARKERS = [
  "situation",
  "context",
  "task",
  "goal",
  "action",
  "built",
  "led",
  "implemented",
  "designed",
  "result",
  "outcome",
  "finally",
  "first",
  "then",
];
const IMPACT_REGEX = /\b\d+(?:\.\d+)?%|\$\d+(?:[.,]\d+)?[kmb]?|\b\d+x\b|\b\d+(?:\.\d+)?\s*(?:ms|s|sec|min|hr|days?|weeks?|users?|requests?)\b/gi;

export const CreateAsyncVideoBoothSchema = z.object({
  promptText: z.string().trim().min(5).max(1000),
  prepSeconds: z.number().int().min(10).max(120).default(30),
  recordSeconds: z.number().int().min(30).max(300).default(120),
  singleTakeEnforced: z.literal(true),
  actualDurationSec: z.number().min(1).max(360),
  transcript: z.string().trim().min(10).max(8000),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchAsyncVideoBoothSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["RECORDED", "REVIEWED", "TIME_LIMIT_EXCEEDED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateAsyncVideoBoothInput = z.infer<typeof CreateAsyncVideoBoothSchema>;

export interface PlaybackRubricBreakdown {
  readonly clarityScorePct: number;
  readonly pacingScorePct: number;
  readonly structureScorePct: number;
  readonly impactScorePct: number;
  readonly wordsCount: number;
  readonly wordsPerMinute: number;
  readonly fillerWordCount: number;
  readonly quantifiedMetricCount: number;
}

export interface AsyncVideoBoothResult {
  readonly promptText: string;
  readonly prepSeconds: number;
  readonly recordSeconds: number;
  readonly singleTakeEnforced: true;
  readonly actualDurationSec: number;
  readonly withinTimeLimit: boolean;
  readonly rubricScorePct: number;
  readonly rubric: PlaybackRubricBreakdown;
  readonly playbackRubricDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F73HandlerDeps {
  readonly repo?: FeatureStateRepository<
    AsyncVideoBoothRow,
    {
      readonly prepSeconds: number;
      readonly recordSeconds: number;
      readonly rubricScorePct: number;
    }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function evaluateAsyncVideoBooth(
  input: CreateAsyncVideoBoothInput,
  degraded: boolean,
): AsyncVideoBoothResult {
  const withinTimeLimit = input.actualDurationSec <= input.recordSeconds;
  const rawTokens = input.transcript
    .toLowerCase()
    .split(/[^a-z0-9%$]+/)
    .filter((t) => t.length > 0);
  const wordsCount = rawTokens.length;
  const durationMin = Math.max(input.actualDurationSec / 60, 1 / 60);
  const wordsPerMinute = Math.round(wordsCount / durationMin);

  let fillerWordCount = 0;
  for (const token of rawTokens) {
    if (FILLER_WORDS.has(token)) fillerWordCount += 1;
  }

  const lowerTranscript = input.transcript.toLowerCase();
  const structureHits = STRUCTURE_MARKERS.filter((m) => lowerTranscript.includes(m)).length;
  const impactMatches = input.transcript.match(IMPACT_REGEX) ?? [];
  const quantifiedMetricCount = impactMatches.length;

  const fillerRatio = wordsCount > 0 ? fillerWordCount / wordsCount : 0;
  const clarityScorePct = clampPct(96 - fillerRatio * 200);

  let pacingScorePct = 100;
  if (wordsPerMinute < 115) {
    pacingScorePct = clampPct(100 - (115 - wordsPerMinute) * 0.8);
  } else if (wordsPerMinute > 165) {
    pacingScorePct = clampPct(100 - (wordsPerMinute - 165) * 0.9);
  }
  if (!withinTimeLimit) {
    pacingScorePct = clampPct(pacingScorePct - 20);
  }

  const structureScorePct = clampPct(40 + Math.min(structureHits, 4) * 15);
  const impactScorePct = clampPct(35 + Math.min(quantifiedMetricCount, 4) * 16.25);

  const weighted =
    clarityScorePct * 0.25 +
    pacingScorePct * 0.25 +
    structureScorePct * 0.25 +
    impactScorePct * 0.25;
  const rubricScorePct = degraded ? Math.min(clampPct(weighted), 70) : clampPct(weighted);

  const rubric: PlaybackRubricBreakdown = {
    clarityScorePct,
    pacingScorePct,
    structureScorePct,
    impactScorePct,
    wordsCount,
    wordsPerMinute,
    fillerWordCount,
    quantifiedMetricCount,
  };

  const playbackRubricDigestSha256 = sha256Hex(
    [
      input.promptText,
      String(input.prepSeconds),
      String(input.recordSeconds),
      String(input.actualDurationSec),
      String(withinTimeLimit),
      String(rubricScorePct),
      String(clarityScorePct),
      String(pacingScorePct),
      String(structureScorePct),
      String(impactScorePct),
      degraded ? "degraded" : "live",
    ].join("|"),
  );

  return {
    promptText: input.promptText,
    prepSeconds: input.prepSeconds,
    recordSeconds: input.recordSeconds,
    singleTakeEnforced: true,
    actualDurationSec: input.actualDurationSec,
    withinTimeLimit,
    rubricScorePct,
    rubric,
    playbackRubricDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F73HandlerDeps) {
  return deps?.repo ?? new PrismaAsyncVideoBoothRepository();
}

function getLedger(deps?: F73HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F73HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: AsyncVideoBoothRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    prepSeconds: row.prepSeconds,
    recordSeconds: row.recordSeconds,
    rubricScorePct: row.rubricScorePct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF73List(
  request: Request,
  deps?: F73HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F73_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F73_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF73Create(
  request: Request,
  deps?: F73HandlerDeps,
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
          message: "Tenant rate limit exceeded for async video screen booth",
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

  const parsed = CreateAsyncVideoBoothSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid async video screen booth payload",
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
            message: "Deleted async video booth session cannot be resurrected",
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
      F73_EVENT_TYPE,
      F73_EVENT_SOURCE,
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

  const result = evaluateAsyncVideoBooth(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.withinTimeLimit
      ? "RECORDED"
      : "TIME_LIMIT_EXCEEDED";
  const auditChecksum = computeChainedAuditChecksum(
    F73_GENESIS_CHECKSUM,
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
    prepSeconds: result.prepSeconds,
    recordSeconds: result.recordSeconds,
    rubricScorePct: result.rubricScorePct,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F73_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F73_EVENT_TYPE,
    F73_EVENT_SOURCE,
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

export async function handleF73Get(
  request: Request,
  id: string,
  deps?: F73HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Async video booth session not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF73Patch(
  request: Request,
  id: string,
  deps?: F73HandlerDeps,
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

  const parsed = PatchAsyncVideoBoothSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid async video booth patch payload",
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
      { error: { code: "NOT_FOUND", message: "Async video booth session not found" } },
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
    F73_EVENT_TYPE,
    F73_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF73Delete(
  request: Request,
  id: string,
  deps?: F73HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Async video booth session not found" } },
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

export async function handleF73Stream(
  request: Request,
  id: string,
  deps?: F73HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Async video booth session not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F73_EVENT_TYPE, F73_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
