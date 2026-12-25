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
  type MultiPersonaPanelSessionRow,
  PrismaMultiPersonaPanelSessionRepository,
} from "@/lib/prod/batch10-repositories";

export const F49_FEATURE_CODE = "R06-F49";
export const F49_EVENT_TYPE = "com.vitatalent.r06.multi_persona_panel_simulator.v1";
export const F49_EVENT_SOURCE = "/api/v2/prod/multi-persona-panel";
const F49_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const PanelPersonaSchema = z.enum(["EM", "PM", "STAFF_ENG"]);
export type PanelPersona = z.infer<typeof PanelPersonaSchema>;

export const PanelistConfigSchema = z.object({
  persona: PanelPersonaEnumHelper(),
  voiceId: z.string().trim().min(2).max(64),
  focusArea: z.string().trim().min(2).max(160).optional(),
});

function PanelPersonaEnumHelper() {
  return PanelPersonaSchema;
}

export const CreateMultiPersonaPanelSchema = z
  .object({
    topic: z.string().trim().min(3).max(240),
    candidatePriorAnswer: z.string().trim().min(5).max(4000),
    panelists: z.array(PanelistConfigSchema).length(3),
    maxRounds: z.number().int().min(1).max(6).default(3),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    const seenPersonas = new Set<string>();
    const seenVoices = new Set<string>();

    data.panelists.forEach((panelist, index) => {
      if (seenPersonas.has(panelist.persona)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["panelists", index, "persona"],
          message: `Duplicate persona "${panelist.persona}" is not allowed; panel must include EM, PM, and STAFF_ENG.`,
        });
      }
      seenPersonas.add(panelist.persona);

      const normalizedVoice = panelist.voiceId.toLowerCase();
      if (seenVoices.has(normalizedVoice)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["panelists", index, "voiceId"],
          message: `Duplicate voiceId "${panelist.voiceId}" is not allowed; all 3 panelists must have distinct voice IDs.`,
        });
      }
      seenVoices.add(normalizedVoice);
    });
  });

export const PatchMultiPersonaPanelSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["ACTIVE", "PAUSED", "COMPLETED", "DEGRADED_TEMPLATE_FALLBACK", "ARCHIVED"])
    .optional(),
  candidatePriorAnswer: z.string().trim().min(5).max(4000).optional(),
});

export type CreateMultiPersonaPanelInput = z.infer<typeof CreateMultiPersonaPanelSchema>;
export type PanelistConfig = z.infer<typeof PanelistConfigSchema>;

export interface PanelProbeTurn {
  readonly turnIndex: number;
  readonly persona: PanelPersona;
  readonly voiceId: string;
  readonly fsmState: string;
  readonly referencesPriorPersona: PanelPersona | null;
  readonly referencedAnswerExcerpt: string;
  readonly question: string;
  readonly evaluationLens: string;
}

export interface FsmTransition {
  readonly fromState: string;
  readonly toState: string;
  readonly persona: PanelPersona;
  readonly voiceId: string;
}

export interface MultiPersonaPanelResult {
  readonly topic: string;
  readonly panelistCount: number;
  readonly crossProbeCount: number;
  readonly distinctVoicesVerified: boolean;
  readonly coherenceScore: number;
  readonly currentFsmState: string;
  readonly fsmTransitions: readonly FsmTransition[];
  readonly probes: readonly PanelProbeTurn[];
  readonly degradedFallbackUsed: boolean;
}

export interface F49HandlerDeps {
  readonly repo?: FeatureStateRepository<
    MultiPersonaPanelSessionRow,
    { readonly panelistCount: number; readonly crossProbeCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const PERSONA_ORDER: readonly PanelPersona[] = ["EM", "PM", "STAFF_ENG"];

const PERSONA_DEFAULT_FOCUS: Record<PanelPersona, string> = {
  EM: "execution, ownership, and team scaling trade-offs",
  PM: "customer impact, prioritization metrics, and launch risks",
  STAFF_ENG: "system architecture, failure modes, and long-term maintainability",
};

function extractAnswerExcerpt(answer: string): string {
  const cleaned = answer.replace(/\s+/g, " ").trim();
  if (cleaned.length <= 96) return cleaned;
  return `${cleaned.slice(0, 93)}...`;
}

function buildProbeQuestion(
  persona: PanelPersona,
  topic: string,
  excerpt: string,
  priorPersona: PanelPersona | null,
  focusArea: string,
  degraded: boolean,
): string {
  const handoff = priorPersona ? `Building on the ${priorPersona} perspective, ` : "";
  if (degraded) {
    return `${handoff}[${persona}] Regarding "${excerpt}" on ${topic}, outline one measurable risk and mitigation for ${focusArea}.`;
  }
  switch (persona) {
    case "EM":
      return `${handoff}You mentioned "${excerpt}" regarding ${topic}. How would you align engineering capacity, unblock dependencies, and measure team delivery reliability?`;
    case "PM":
      return `${handoff}Given "${excerpt}" on ${topic}, what customer segment or KPI would justify prioritizing this scope over competing roadmap bets?`;
    case "STAFF_ENG":
      return `${handoff}Following up on "${excerpt}" for ${topic}, where does the design fail under 10x load and what invariants prevent cascading regressions?`;
  }
}

export function simulateMultiPersonaPanel(
  input: CreateMultiPersonaPanelInput,
  degraded: boolean,
): MultiPersonaPanelResult {
  const panelistByPersona = new Map<PanelPersona, PanelistConfig>();
  for (const panelist of input.panelists) {
    panelistByPersona.set(panelist.persona, panelist);
  }

  const orderedPanelists: PanelistConfig[] = PERSONA_ORDER.map(
    (persona) => panelistByPersona.get(persona) ?? input.panelists[0],
  );
  const distinctVoices = new Set(input.panelists.map((p) => p.voiceId.toLowerCase()));
  const distinctVoicesVerified = distinctVoices.size === 3;

  const excerpt = extractAnswerExcerpt(input.candidatePriorAnswer);
  const totalTurns = degraded ? 3 : input.maxRounds;

  const fsmTransitions: FsmTransition[] = [];
  const probes: PanelProbeTurn[] = [];
  let currentState = "INIT";
  let priorPersona: PanelPersona | null = null;

  for (let i = 0; i < totalTurns; i += 1) {
    const panelist = orderedPanelists[i % orderedPanelists.length];
    const nextState = `TURN_${i + 1}_${panelist.persona}`;
    const focusArea = panelist.focusArea ?? PERSONA_DEFAULT_FOCUS[panelist.persona];

    fsmTransitions.push({
      fromState: currentState,
      toState: nextState,
      persona: panelist.persona,
      voiceId: panelist.voiceId,
    });

    probes.push({
      turnIndex: i + 1,
      persona: panelist.persona,
      voiceId: panelist.voiceId,
      fsmState: nextState,
      referencesPriorPersona: priorPersona,
      referencedAnswerExcerpt: excerpt,
      question: buildProbeQuestion(
        panelist.persona,
        input.topic,
        excerpt,
        priorPersona,
        focusArea,
        degraded,
      ),
      evaluationLens: focusArea,
    });

    currentState = nextState;
    priorPersona = panelist.persona;
  }

  const chainedCount = probes.filter((p) => p.referencesPriorPersona !== null).length;
  const distinctPersonaCount = new Set(probes.map((p) => p.persona)).size;
  const baseScore =
    (distinctVoicesVerified ? 40 : 0) +
    Math.min(distinctPersonaCount, 3) * 12 +
    Math.min(chainedCount * 8, 16) +
    (excerpt.length >= 10 ? 8 : 4);
  const coherenceScore = Math.max(0, Math.min(100, degraded ? Math.min(baseScore, 88) : baseScore));

  return {
    topic: input.topic,
    panelistCount: input.panelists.length,
    crossProbeCount: probes.length,
    distinctVoicesVerified,
    coherenceScore,
    currentFsmState: currentState,
    fsmTransitions,
    probes,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F49HandlerDeps) {
  return deps?.repo ?? new PrismaMultiPersonaPanelSessionRepository();
}

function getLedger(deps?: F49HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F49HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: MultiPersonaPanelSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    panelistCount: row.panelistCount,
    crossProbeCount: row.crossProbeCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF49List(
  request: Request,
  deps?: F49HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F49_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F49_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF49Create(
  request: Request,
  deps?: F49HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for panel simulator." } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateMultiPersonaPanelSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid multi-persona panel payload.",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  if (parsed.data.targetTenantId && parsed.data.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Cross-tenant resource access denied." } },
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
            message: "Deleted multi-persona panel session cannot be resurrected.",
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
            message: "Idempotency key already used with a different payload.",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(
      F49_EVENT_TYPE,
      F49_EVENT_SOURCE,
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

  const result = simulateMultiPersonaPanel(parsed.data, degraded);
  const status = degraded ? "DEGRADED_TEMPLATE_FALLBACK" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F49_GENESIS_CHECKSUM,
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
    panelistCount: result.panelistCount,
    crossProbeCount: result.crossProbeCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F49_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F49_EVENT_TYPE, F49_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF49Get(
  request: Request,
  id: string,
  deps?: F49HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Multi-persona panel session not found." } },
      404,
    );
  }

  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF49Patch(
  request: Request,
  id: string,
  deps?: F49HandlerDeps,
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
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = PatchMultiPersonaPanelSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid multi-persona panel patch payload.",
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
      { error: { code: "NOT_FOUND", message: "Multi-persona panel session not found." } },
      404,
    );
  }
  if (existing.version !== parsed.data.expectedVersion) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: `Expected version ${parsed.data.expectedVersion} does not match current version ${existing.version}.`,
        },
      },
      409,
    );
  }

  const nextStatus = parsed.data.status ?? existing.status;
  let nextPayloadJson = existing.payloadJson as unknown as Prisma.InputJsonValue;
  let nextResultJson = existing.resultJson as unknown as Prisma.InputJsonValue;
  let nextPayloadHash = existing.payloadHash;
  let nextPanelistCount = existing.panelistCount;
  let nextCrossProbeCount = existing.crossProbeCount;

  if (parsed.data.candidatePriorAnswer !== undefined) {
    const parsedExisting = CreateMultiPersonaPanelSchema.safeParse(existing.payloadJson);
    if (parsedExisting.success) {
      const nextInput: CreateMultiPersonaPanelInput = {
        ...parsedExisting.data,
        candidatePriorAnswer: parsed.data.candidatePriorAnswer,
      };
      const nextResult = simulateMultiPersonaPanel(nextInput, existing.degradedFallbackUsed);
      nextPayloadJson = nextInput as unknown as Prisma.InputJsonValue;
      nextResultJson = nextResult as unknown as Prisma.InputJsonValue;
      nextPayloadHash = computePayloadHash(nextInput);
      nextPanelistCount = nextResult.panelistCount;
      nextCrossProbeCount = nextResult.crossProbeCount;
    }
  }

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
    panelistCount: nextPanelistCount,
    crossProbeCount: nextCrossProbeCount,
    payloadJson: nextPayloadJson,
    resultJson: nextResultJson,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected." } },
      409,
    );
  }

  const event = buildCloudEvent(F49_EVENT_TYPE, F49_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF49Delete(
  request: Request,
  id: string,
  deps?: F49HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Multi-persona panel session not found." } },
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

export async function handleF49Stream(
  request: Request,
  id: string,
  deps?: F49HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Multi-persona panel session not found." } },
      404,
    );
  }

  const event = buildCloudEvent(F49_EVENT_TYPE, F49_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
