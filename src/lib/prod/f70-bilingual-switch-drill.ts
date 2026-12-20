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
  type BilingualSwitchDrillRow,
  PrismaBilingualSwitchDrillRepository,
} from "@/lib/prod/batch14-repositories";

export const F70_FEATURE_CODE = "R06-F70";
export const F70_EVENT_TYPE =
  "com.vitatalent.r06.bilingual_code_switch_interview_drill.v1";
export const F70_EVENT_SOURCE = "/api/v2/prod/bilingual-switch-drill";
export const F70_SWITCH_SLA_MS = 1000;
const F70_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const SupportedLocaleSchema = z.enum([
  "en-US",
  "hi-IN",
  "de-DE",
  "ja-JP",
  "es-ES",
  "fr-FR",
]);

export type SupportedLocale = z.infer<typeof SupportedLocaleSchema>;

const DrillTurnSchema = z.object({
  locale: SupportedLocaleSchema,
  utterance: z.string().trim().min(2).max(1200),
});

export const CreateBilingualSwitchDrillSchema = z
  .object({
    sessionTitle: z.string().trim().min(2).max(160),
    primaryLocale: SupportedLocaleSchema,
    secondaryLocale: SupportedLocaleSchema,
    turns: z.array(DrillTurnSchema).min(2).max(40),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .refine((data) => data.primaryLocale !== data.secondaryLocale, {
    message: "primaryLocale and secondaryLocale must differ",
    path: ["secondaryLocale"],
  });

export const PatchBilingualSwitchDrillSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["COMPLETED", "SLA_BREACH", "DEGRADED_FALLBACK", "REVIEWED"])
    .optional(),
});

export type CreateBilingualSwitchDrillInput = z.infer<
  typeof CreateBilingualSwitchDrillSchema
>;

export interface LocaleTransition {
  readonly turnIndex: number;
  readonly fromLocale: SupportedLocale;
  readonly toLocale: SupportedLocale;
}

export interface BilingualSwitchDrillResult {
  readonly sessionTitle: string;
  readonly primaryLocale: SupportedLocale;
  readonly secondaryLocale: SupportedLocale;
  readonly turnCount: number;
  readonly switchCount: number;
  readonly switchLatencyMs: number;
  readonly withinSwitchSla: boolean;
  readonly fluencyConsistencyScore: number;
  readonly localeDistribution: Readonly<Record<SupportedLocale, number>>;
  readonly transitions: readonly LocaleTransition[];
  readonly sessionManifestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F70HandlerDeps {
  readonly repo?: FeatureStateRepository<
    BilingualSwitchDrillRow,
    {
      readonly primaryLocale: string;
      readonly secondaryLocale: string;
      readonly switchLatencyMs: number;
    }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function emptyDistribution(): Record<SupportedLocale, number> {
  return {
    "en-US": 0,
    "hi-IN": 0,
    "de-DE": 0,
    "ja-JP": 0,
    "es-ES": 0,
    "fr-FR": 0,
  };
}

export function evaluateBilingualSwitchDrill(
  input: CreateBilingualSwitchDrillInput,
  degraded: boolean,
): BilingualSwitchDrillResult {
  const evalStart = performance.now();
  const distribution = emptyDistribution();
  const transitions: LocaleTransition[] = [];

  let totalTokens = 0;
  const distinctTokens = new Set<string>();

  for (let i = 0; i < input.turns.length; i += 1) {
    const turn = input.turns[i]!;
    distribution[turn.locale] += 1;

    if (i > 0) {
      const prev = input.turns[i - 1]!;
      if (prev.locale !== turn.locale) {
        transitions.push({
          turnIndex: i,
          fromLocale: prev.locale,
          toLocale: turn.locale,
        });
      }
    }

    const words = turn.utterance
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    totalTokens += words.length;
    for (const w of words) {
      distinctTokens.add(w);
    }
  }

  const switchCount = transitions.length;
  const primaryCount = distribution[input.primaryLocale];
  const secondaryCount = distribution[input.secondaryLocale];
  const pairedCount = primaryCount + secondaryCount;

  const balanceScore =
    pairedCount > 0
      ? 1 - Math.abs(primaryCount - secondaryCount) / pairedCount
      : 0;
  const lexicalDiversity =
    totalTokens > 0 ? Math.min(1, distinctTokens.size / totalTokens) : 0;
  const switchReadiness =
    switchCount > 0 ? Math.min(1, switchCount / Math.max(1, input.turns.length - 1)) : 0;

  const rawScore = degraded
    ? Math.round(50 + balanceScore * 30)
    : Math.round(balanceScore * 45 + lexicalDiversity * 30 + switchReadiness * 25);
  const fluencyConsistencyScore = Math.max(0, Math.min(100, rawScore));

  const switchLatencyMs = Math.max(
    1,
    Math.round((performance.now() - evalStart) * 100) / 100,
  );
  const withinSwitchSla = switchLatencyMs < F70_SWITCH_SLA_MS;

  const manifestMaterial = [
    input.sessionTitle,
    input.primaryLocale,
    input.secondaryLocale,
    String(input.turns.length),
    String(switchCount),
    String(fluencyConsistencyScore),
    transitions.map((t) => `${t.turnIndex}:${t.fromLocale}->${t.toLocale}`).join(","),
    input.turns.map((t) => `${t.locale}:${sha256Hex(t.utterance).slice(0, 12)}`).join("|"),
  ].join("||");

  const sessionManifestSha256 = sha256Hex(manifestMaterial);

  return {
    sessionTitle: input.sessionTitle,
    primaryLocale: input.primaryLocale,
    secondaryLocale: input.secondaryLocale,
    turnCount: input.turns.length,
    switchCount,
    switchLatencyMs,
    withinSwitchSla,
    fluencyConsistencyScore,
    localeDistribution: distribution,
    transitions,
    sessionManifestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F70HandlerDeps) {
  return deps?.repo ?? new PrismaBilingualSwitchDrillRepository();
}

function getLedger(deps?: F70HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F70HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: BilingualSwitchDrillRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    primaryLocale: row.primaryLocale,
    secondaryLocale: row.secondaryLocale,
    switchLatencyMs: row.switchLatencyMs,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF70List(
  request: Request,
  deps?: F70HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F70_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F70_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF70Create(
  request: Request,
  deps?: F70HandlerDeps,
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
          message: "Tenant rate limit exceeded for bilingual code-switch drill",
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

  const parsed = CreateBilingualSwitchDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid bilingual code-switch drill payload",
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
            message: "Deleted bilingual switch drill cannot be resurrected",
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
      F70_EVENT_TYPE,
      F70_EVENT_SOURCE,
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

  const result = evaluateBilingualSwitchDrill(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.withinSwitchSla
      ? "COMPLETED"
      : "SLA_BREACH";
  const auditChecksum = computeChainedAuditChecksum(
    F70_GENESIS_CHECKSUM,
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
    primaryLocale: result.primaryLocale,
    secondaryLocale: result.secondaryLocale,
    switchLatencyMs: result.switchLatencyMs,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F70_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F70_EVENT_TYPE,
    F70_EVENT_SOURCE,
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

export async function handleF70Get(
  request: Request,
  id: string,
  deps?: F70HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Bilingual switch drill not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF70Patch(
  request: Request,
  id: string,
  deps?: F70HandlerDeps,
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

  const parsed = PatchBilingualSwitchDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid bilingual switch drill patch payload",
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
      { error: { code: "NOT_FOUND", message: "Bilingual switch drill not found" } },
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
    F70_EVENT_TYPE,
    F70_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF70Delete(
  request: Request,
  id: string,
  deps?: F70HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Bilingual switch drill not found" } },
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

export async function handleF70Stream(
  request: Request,
  id: string,
  deps?: F70HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Bilingual switch drill not found" } },
      404,
    );
  }

  const event = buildCloudEvent(
    F70_EVENT_TYPE,
    F70_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}
