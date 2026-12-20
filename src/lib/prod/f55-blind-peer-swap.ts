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
  type BlindPeerSwapMatchRow,
  PrismaBlindPeerSwapMatchRepository,
} from "@/lib/prod/batch11-repositories";

export const F55_FEATURE_CODE = "R06-F55";
export const F55_EVENT_TYPE = "com.vitatalent.r06.blind_peer_swap_mock_exchange.v1";
export const F55_EVENT_SOURCE = "/api/v2/prod/blind-peer-swap";
const F55_GENESIS_CHECKSUM = "0".repeat(64);
export const F55_MATCH_SLA_SEC = 120;
export const F55_DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const RoleTrackSchema = z.enum([
  "backend",
  "frontend",
  "fullstack",
  "ml_ai",
  "systems",
  "product",
  "data",
]);

export const LevelBandSchema = z.enum(["L4", "L5", "L6", "L7"]);

export const RoundTypeSchema = z.enum([
  "system_design",
  "coding",
  "behavioral",
  "architecture",
]);

export const CreateBlindPeerSwapSchema = z.object({
  candidateId: z.string().trim().min(2).max(128),
  candidateEmail: z.string().trim().email().max(254).optional(),
  candidateName: z.string().trim().min(1).max(120).optional(),
  roleTrack: RoleTrackSchema,
  levelBand: LevelBandSchema,
  preferredRoundTypes: z.array(RoundTypeSchema).min(1).max(2).default(["system_design", "coding"]),
  timezoneOffsetHours: z.number().int().min(-12).max(14).default(0),
  availabilityWindowMin: z.number().int().min(30).max(120).default(60),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchBlindPeerSwapSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["MATCHED", "IN_SESSION", "COMPLETED", "CANCELLED", "DEGRADED_CACHE"]).optional(),
});

export type CreateBlindPeerSwapInput = z.infer<typeof CreateBlindPeerSwapSchema>;
export type RoleTrack = z.infer<typeof RoleTrackSchema>;
export type LevelBand = z.infer<typeof LevelBandSchema>;
export type RoundType = z.infer<typeof RoundTypeSchema>;

export interface MockSwapRound {
  readonly roundNumber: 1 | 2;
  readonly interviewerAlias: string;
  readonly intervieweeAlias: string;
  readonly roundType: RoundType;
  readonly durationMin: number;
  readonly prompts: readonly string[];
  readonly rubricFocus: readonly string[];
}

export interface BlindPeerSwapResult {
  readonly blindAlias: string;
  readonly partnerBlindAlias: string;
  readonly roleTrack: RoleTrack;
  readonly levelBand: LevelBand;
  readonly piiStrippedVerified: boolean;
  readonly exchangeCostUsd: 0;
  readonly freeSwapVerified: true;
  readonly sharedQuestionPackId: string;
  readonly rounds: readonly MockSwapRound[];
  readonly estimatedMatchSec: number;
  readonly matchSlaSec: number;
  readonly withinMatchSla: boolean;
  readonly matchManifestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F55HandlerDeps {
  readonly repo?: FeatureStateRepository<
    BlindPeerSwapMatchRow,
    { readonly blindAlias: string; readonly levelBand: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const LEVEL_PROMPT_DEPTH: Record<LevelBand, string> = {
  L4: "core correctness, clear API contracts, and unit-level edge cases",
  L5: "service ownership, failure-mode handling, and observability trade-offs",
  L6: "multi-team architecture, capacity planning, and tail-latency SLAs",
  L7: "org-wide platform strategy, cost envelopes, and multi-year migration paths",
};

const ROLE_DOMAIN_SCENARIO: Record<RoleTrack, string> = {
  backend: "idempotent distributed job scheduler with exactly-once delivery semantics",
  frontend: "offline-first collaborative workspace with optimistic state reconciliation",
  fullstack: "real-time notification and activity feed with tenant-isolated caching",
  ml_ai: "low-latency retrieval-augmented ranking pipeline with online evaluation gates",
  systems: "write-ahead log compaction engine under strict memory and fsync budgets",
  product: "zero-to-one enterprise onboarding workflow with activation funnel instrumentation",
  data: "multi-region streaming ingestion lakehouse with schema evolution guarantees",
};

const ROUND_RUBRIC_MAP: Record<RoundType, readonly string[]> = {
  system_design: ["requirements scoping", "data modeling", "scalability bottlenecks", "failure recovery"],
  coding: ["problem decomposition", "time/space complexity", "edge-case rigor", "clean modularity"],
  behavioral: ["ownership & agency", "conflict resolution", "measurable impact", "retrospective learning"],
  architecture: ["boundary isolation", "operability", "security posture", "evolutionary trade-offs"],
};

function buildBlindedAlias(
  namespace: string,
  tenantId: string,
  input: CreateBlindPeerSwapInput,
  seed: string,
): string {
  const digest = sha256Hex(
    `${namespace}|${tenantId}|${input.roleTrack}|${input.levelBand}|${input.candidateId}|${seed}`,
  );
  return `peer-${digest.slice(0, 12)}`;
}

function containsPiiLeak(candidate: CreateBlindPeerSwapInput, serialized: string): boolean {
  const hay = serialized.toLowerCase();
  if (candidate.candidateEmail && hay.includes(candidate.candidateEmail.toLowerCase())) {
    return true;
  }
  if (
    candidate.candidateName &&
    candidate.candidateName.trim().length >= 3 &&
    hay.includes(candidate.candidateName.trim().toLowerCase())
  ) {
    return true;
  }
  if (hay.includes(candidate.candidateId.toLowerCase())) {
    return true;
  }
  return false;
}

export function buildBlindPeerSwapMatch(
  input: CreateBlindPeerSwapInput,
  tenantId: string,
  seed: string,
  degraded: boolean,
): BlindPeerSwapResult {
  const blindAlias = buildBlindedAlias("self", tenantId, input, seed);
  const partnerBlindAlias = buildBlindedAlias("partner", tenantId, input, seed);
  const roundDurationMin = Math.max(15, Math.floor(input.availabilityWindowMin / 2));

  const primaryRoundType: RoundType = input.preferredRoundTypes[0] ?? "system_design";
  const secondaryRoundType: RoundType = input.preferredRoundTypes[1] ?? primaryRoundType;

  const domainScenario = ROLE_DOMAIN_SCENARIO[input.roleTrack];
  const depthFocus = LEVEL_PROMPT_DEPTH[input.levelBand];

  const roundOnePrompts: readonly string[] = degraded
    ? [
        `[Cached Pool] Outline the core interfaces for a ${domainScenario}.`,
        `[Cached Pool] Identify two primary risks calibrated for ${input.levelBand} (${depthFocus}).`,
      ]
    : [
        `Design a ${domainScenario} calibrated to ${input.levelBand}, emphasizing ${depthFocus}.`,
        `Walk through a degraded dependency incident and quantify recovery SLIs/SLOs.`,
      ];

  const roundTwoPrompts: readonly string[] = degraded
    ? [
        `[Cached Pool] Present a ${input.levelBand} critique of trade-offs in a ${input.roleTrack} system.`,
        `[Cached Pool] Describe how you verify correctness and prevent regressions under load.`,
      ]
    : [
        `Swap roles: evaluate an alternative ${input.roleTrack} solution targeting ${depthFocus}.`,
        `Propose concrete rollback criteria, security checks, and follow-up telemetry.`,
      ];

  const rounds: readonly MockSwapRound[] = [
    {
      roundNumber: 1,
      interviewerAlias: blindAlias,
      intervieweeAlias: partnerBlindAlias,
      roundType: primaryRoundType,
      durationMin: roundDurationMin,
      prompts: roundOnePrompts,
      rubricFocus: ROUND_RUBRIC_MAP[primaryRoundType],
    },
    {
      roundNumber: 2,
      interviewerAlias: partnerBlindAlias,
      intervieweeAlias: blindAlias,
      roundType: secondaryRoundType,
      durationMin: roundDurationMin,
      prompts: roundTwoPrompts,
      rubricFocus: ROUND_RUBRIC_MAP[secondaryRoundType],
    },
  ];

  const matchSeedHex = sha256Hex(`${blindAlias}|${partnerBlindAlias}|${input.timezoneOffsetHours}`);
  const matchSeedByte = Number.parseInt(matchSeedHex.slice(0, 2), 16);
  const estimatedMatchSec = degraded
    ? 12 + (matchSeedByte % 30)
    : 18 + (matchSeedByte % 85);

  const sharedQuestionPackId = `pack-${sha256Hex(
    `${input.roleTrack}|${input.levelBand}|${primaryRoundType}|${secondaryRoundType}|${degraded ? "deg" : "std"}`,
  ).slice(0, 12)}`;

  const matchManifestSha256 = sha256Hex(
    `${blindAlias}|${partnerBlindAlias}|${input.roleTrack}|${input.levelBand}|${sharedQuestionPackId}|${estimatedMatchSec}`,
  );

  const piiCheckSurface = JSON.stringify({
    blindAlias,
    partnerBlindAlias,
    sharedQuestionPackId,
    rounds,
  });

  return {
    blindAlias,
    partnerBlindAlias,
    roleTrack: input.roleTrack,
    levelBand: input.levelBand,
    piiStrippedVerified: !containsPiiLeak(input, piiCheckSurface),
    exchangeCostUsd: 0,
    freeSwapVerified: true,
    sharedQuestionPackId,
    rounds,
    estimatedMatchSec,
    matchSlaSec: F55_MATCH_SLA_SEC,
    withinMatchSla: estimatedMatchSec <= F55_MATCH_SLA_SEC,
    matchManifestSha256,
    degradedFallbackUsed: degraded,
  };
}

function sanitizeStoredPayload(input: CreateBlindPeerSwapInput): Prisma.InputJsonValue {
  return {
    candidateHash: sha256Hex(input.candidateId),
    roleTrack: input.roleTrack,
    levelBand: input.levelBand,
    preferredRoundTypes: input.preferredRoundTypes,
    timezoneOffsetHours: input.timezoneOffsetHours,
    availabilityWindowMin: input.availabilityWindowMin,
    simulateDegraded: input.simulateDegraded,
  };
}

function getRepo(deps?: F55HandlerDeps) {
  return deps?.repo ?? new PrismaBlindPeerSwapMatchRepository();
}

function getLedger(deps?: F55HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F55HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: BlindPeerSwapMatchRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    blindAlias: row.blindAlias,
    levelBand: row.levelBand,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF55List(
  request: Request,
  deps?: F55HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for peer swap exchange." } },
      429,
    );
  }

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F55_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F55_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF55Create(
  request: Request,
  deps?: F55HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for blind peer swap" } },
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

  const parsed = CreateBlindPeerSwapSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid blind peer swap payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted peer swap match cannot be resurrected" } },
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
    const event = buildCloudEvent(F55_EVENT_TYPE, F55_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = buildBlindPeerSwapMatch(
    parsed.data,
    auth.principal.tenantId,
    idempotencyKey,
    degraded,
  );
  const status = degraded ? "DEGRADED_CACHE" : "MATCHED";
  const auditChecksum = computeChainedAuditChecksum(
    F55_GENESIS_CHECKSUM,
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
    blindAlias: result.blindAlias,
    levelBand: result.levelBand,
    payloadJson: sanitizeStoredPayload(parsed.data),
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F55_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F55_EVENT_TYPE, F55_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF55Get(
  request: Request,
  id: string,
  deps?: F55HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Blind peer swap match not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF55Patch(
  request: Request,
  id: string,
  deps?: F55HandlerDeps,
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

  const parsed = PatchBlindPeerSwapSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid blind peer swap patch payload",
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
      { error: { code: "NOT_FOUND", message: "Blind peer swap match not found" } },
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

  const event = buildCloudEvent(F55_EVENT_TYPE, F55_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF55Delete(
  request: Request,
  id: string,
  deps?: F55HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Blind peer swap match not found" } },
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

export async function handleF55Stream(
  request: Request,
  id: string,
  deps?: F55HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Blind peer swap match not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F55_EVENT_TYPE, F55_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
