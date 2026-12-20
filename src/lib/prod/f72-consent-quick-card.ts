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
  type ConsentQuickCardRow,
  PrismaConsentQuickCardRepository,
} from "@/lib/prod/batch15-repositories";

export const F72_FEATURE_CODE = "R06-F72";
export const F72_EVENT_TYPE = "com.vitatalent.r06.consent_mode_acronym_fact_quick_card.v1";
export const F72_EVENT_SOURCE = "/api/v2/prod/consent-quick-card";
const F72_GENESIS_CHECKSUM = "0".repeat(64);
const F72_LOOKUP_SLA_MS = 30;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const QuickCardItemSchema = z.object({
  acronym: z.string().trim().min(1).max(32),
  fact: z.string().trim().min(2).max(240),
  metric: z.string().trim().min(1).max(80),
});

export const CreateConsentQuickCardSchema = z.object({
  consentModeVisible: z.literal(true),
  queryKeyword: z.string().trim().min(1).max(80),
  cards: z.array(QuickCardItemSchema).min(1).max(50),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchConsentQuickCardSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["ACTIVE", "PINNED", "DEGRADED_FALLBACK"]).optional(),
});

export type QuickCardItem = z.infer<typeof QuickCardItemSchema>;
export type CreateConsentQuickCardInput = z.infer<typeof CreateConsentQuickCardSchema>;

export interface PinnedQuickCard extends QuickCardItem {
  readonly pinned: true;
  readonly matchedField: "acronym" | "fact" | "metric";
}

export interface ConsentQuickCardResult {
  readonly consentModeVisible: true;
  readonly policyTransparent: true;
  readonly queryKeyword: string;
  readonly matchedCardCount: number;
  readonly matchedCards: readonly PinnedQuickCard[];
  readonly lookupLatencyMs: number;
  readonly within30msSla: boolean;
  readonly cardsDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F72HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ConsentQuickCardRow,
    { readonly matchedCardCount: number; readonly lookupLatencyMs: number }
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
    .filter((token) => token.length > 0);
}

/**
 * Deterministic consent-mode quick-card lookup engine.
 * Indexes acronym, fact, and metric fields in-memory and enforces <30ms lookup SLA
 * with a strictly visible, policy-transparent window flag.
 */
export function lookupConsentQuickCards(
  input: CreateConsentQuickCardInput,
  degraded: boolean,
): ConsentQuickCardResult {
  const startMs = performance.now();
  const keywordLower = input.queryKeyword.trim().toLowerCase();
  const queryTokens = tokenize(keywordLower);

  const tokenIndex = new Map<string, number[]>();
  input.cards.forEach((card, idx) => {
    const tokens = new Set([
      ...tokenize(card.acronym),
      ...tokenize(card.fact),
      ...tokenize(card.metric),
    ]);
    for (const token of tokens) {
      const bucket = tokenIndex.get(token);
      if (bucket) {
        bucket.push(idx);
      } else {
        tokenIndex.set(token, [idx]);
      }
    }
  });

  const candidateIndices = new Set<number>();
  for (const qToken of queryTokens) {
    const exact = tokenIndex.get(qToken);
    if (exact) {
      for (const idx of exact) candidateIndices.add(idx);
    }
  }

  if (candidateIndices.size === 0) {
    input.cards.forEach((card, idx) => {
      if (
        card.acronym.toLowerCase().includes(keywordLower) ||
        card.fact.toLowerCase().includes(keywordLower) ||
        card.metric.toLowerCase().includes(keywordLower)
      ) {
        candidateIndices.add(idx);
      }
    });
  }

  const orderedIndices = Array.from(candidateIndices).sort((a, b) => a - b);
  const matched: PinnedQuickCard[] = [];
  for (const idx of orderedIndices) {
    const card = input.cards[idx]!;
    const matchedField: "acronym" | "fact" | "metric" = card.acronym
      .toLowerCase()
      .includes(keywordLower)
      ? "acronym"
      : card.metric.toLowerCase().includes(keywordLower)
        ? "metric"
        : "fact";
    matched.push({
      acronym: card.acronym,
      fact: card.fact,
      metric: card.metric,
      pinned: true,
      matchedField,
    });
  }

  const finalCards = degraded ? matched.slice(0, 1) : matched;
  const lookupLatencyMs = measureLatencyMs(startMs);
  const cardsDigestSha256 = sha256Hex(
    `${input.queryKeyword}|visible:${String(input.consentModeVisible)}|${finalCards
      .map((c) => `${c.acronym}:${c.metric}`)
      .join(",")}`,
  );

  return {
    consentModeVisible: true,
    policyTransparent: true,
    queryKeyword: input.queryKeyword,
    matchedCardCount: finalCards.length,
    matchedCards: finalCards,
    lookupLatencyMs,
    within30msSla: lookupLatencyMs < F72_LOOKUP_SLA_MS,
    cardsDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F72HandlerDeps) {
  return deps?.repo ?? new PrismaConsentQuickCardRepository();
}

function getLedger(deps?: F72HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F72HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ConsentQuickCardRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    matchedCardCount: row.matchedCardCount,
    lookupLatencyMs: row.lookupLatencyMs,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF72List(
  request: Request,
  deps?: F72HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F72_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F72_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF72Create(
  request: Request,
  deps?: F72HandlerDeps,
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
          message: "Tenant rate limit exceeded for consent quick-card",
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

  const parsed = CreateConsentQuickCardSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid consent quick-card payload",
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
            message: "Deleted consent quick-card cannot be resurrected",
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
      F72_EVENT_TYPE,
      F72_EVENT_SOURCE,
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

  const result = lookupConsentQuickCards(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.matchedCardCount > 0
      ? "PINNED"
      : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F72_GENESIS_CHECKSUM,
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
    matchedCardCount: result.matchedCardCount,
    lookupLatencyMs: result.lookupLatencyMs,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F72_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F72_EVENT_TYPE,
    F72_EVENT_SOURCE,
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

export async function handleF72Get(
  request: Request,
  id: string,
  deps?: F72HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Consent quick-card not found" } },
      404,
    );
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF72Patch(
  request: Request,
  id: string,
  deps?: F72HandlerDeps,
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

  const parsed = PatchConsentQuickCardSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid consent quick-card patch payload",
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
      { error: { code: "NOT_FOUND", message: "Consent quick-card not found" } },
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
    F72_EVENT_TYPE,
    F72_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore({ ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF72Delete(
  request: Request,
  id: string,
  deps?: F72HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Consent quick-card not found" } },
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

export async function handleF72Stream(
  request: Request,
  id: string,
  deps?: F72HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Consent quick-card not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F72_EVENT_TYPE, F72_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
