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
  type JargonTranslatorDrillRow,
  PrismaJargonTranslatorDrillRepository,
} from "@/lib/prod/batch12-repositories";

export const F60_FEATURE_CODE = "R06-F60";
export const F60_EVENT_TYPE = "com.vitatalent.r06.cross_functional_jargon_translator.v1";
export const F60_EVENT_SOURCE = "/api/v2/prod/jargon-translator";
const F60_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const AudiencePersonaSchema = z.enum([
  "EXECUTIVE",
  "CLINICIAN",
  "PRODUCT_MANAGER",
  "BOARD_MEMBER",
]);

export type AudiencePersona = z.infer<typeof AudiencePersonaSchema>;

export const CreateJargonTranslatorDrillSchema = z.object({
  topic: z.string().trim().min(2).max(160),
  audiencePersona: AudiencePersonaSchema,
  explanationText: z.string().trim().min(10).max(10_000),
  extraJargonTerms: z.array(z.string().trim().min(2).max(64)).max(25).default([]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchJargonTranslatorDrillSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["EVALUATED", "NEEDS_SIMPLIFICATION", "CLEAR_FOR_AUDIENCE", "DEGRADED_FALLBACK"])
    .optional(),
  audiencePersona: AudiencePersonaSchema.optional(),
});

export type CreateJargonTranslatorDrillInput = z.infer<typeof CreateJargonTranslatorDrillSchema>;

export interface JargonAnalogyRewrite {
  readonly term: string;
  readonly occurrenceCount: number;
  readonly plainLanguageAnalogy: string;
  readonly audienceNote: string;
}

export interface JargonTranslatorResult {
  readonly topic: string;
  readonly audiencePersona: AudiencePersona;
  readonly totalWords: number;
  readonly jargonTermHits: number;
  readonly jargonDensityPct: number;
  readonly clarityScore1To5: number;
  readonly avgWordsPerSentence: number;
  readonly readabilityGrade: "PLAIN" | "MIXED" | "DENSE";
  readonly flaggedJargonTerms: readonly string[];
  readonly analogyRewrites: readonly JargonAnalogyRewrite[];
  readonly drillSnapshotSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F60HandlerDeps {
  readonly repo?: FeatureStateRepository<
    JargonTranslatorDrillRow,
    { readonly audiencePersona: string; readonly clarityScore1To5: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const JARGON_ANALOGIES: Readonly<Record<string, string>> = {
  kubernetes: "an automated staffing coordinator that keeps software services running and replaces failing ones",
  idempotency: "a safety check ensuring a repeated request only takes effect once, like pressing an elevator button twice",
  idempotent: "safe to retry without causing duplicate actions, like pressing an elevator button multiple times",
  sharding: "splitting one giant ledger into smaller regional filing cabinets so lookups stay fast",
  microservices: "separating one big department into small specialized teams that communicate via clear requests",
  latency: "the waiting time between asking a question and receiving the first answer",
  p99: "the slow-end experience seen by the unluckiest 1 in 100 requests",
  throughput: "how many tasks the system completes per minute during normal or peak traffic",
  backpressure: "asking senders to slow down temporarily so the receiving team is not overwhelmed",
  serialization: "packing structured information into a compact envelope so it can travel safely across systems",
  deserialization: "unpacking a received message envelope back into structured records",
  orm: "a translator that lets application code read and update database records without hand-written queries",
  graphql: "a custom order form where callers request only the exact fields they need",
  grpc: "a fast, tightly typed phone line between internal software services",
  protobuf: "a strict shorthand format that shrinks messages between internal services",
  oauth: "a temporary visitor badge that grants limited access without sharing a password",
  jwt: "a tamper-evident digital pass that proves who is making a request",
  rbac: "role-based permissions where access matches a person's job function",
  etl: "collecting raw records from multiple sources, cleaning them, and storing them for reporting",
  cdc: "a live change feed that forwards database updates as soon as they happen",
  kafka: "a durable conveyor belt that streams events so multiple teams can process them reliably",
  redis: "a quick-access notepad kept in memory for frequently requested answers",
  vector: "a numeric fingerprint representing the meaning of text or images for similarity matching",
  embedding: "a compact summary of meaning used to compare how closely two items relate",
  transformer: "a modern language model design that weighs context across a whole passage at once",
  quantization: "rounding model weights slightly so it runs faster and costs less without major quality loss",
  rag: "looking up approved reference documents before drafting an answer so responses stay grounded",
  hallucination: "a confident-sounding answer that is not backed by actual source facts",
  observability: "having dashboards, logs, and alerts that show how healthy the system is in real time",
  telemetry: "automated health measurements reported continuously by running software",
  webhook: "an automated notification sent immediately when an important event occurs",
  mutex: "a single-key lock ensuring only one worker edits a shared record at a time",
  deadlock: "two workers each waiting for the other to release a resource so neither can finish",
  cache: "keeping copies of popular answers nearby so repeated lookups finish instantly",
  endpoint: "a specific address where another system can send a request",
  payload: "the actual content delivered inside a request or message",
  schema: "the agreed blueprint describing which fields a record must contain",
  migration: "a controlled update that changes how stored records are structured",
  pipeline: "an ordered assembly line of automated steps that process data or releases",
  sla: "a formal service commitment with agreed uptime or response targets",
  slo: "an internal reliability goal tracked to protect customer experience",
};

const AUDIENCE_NOTES: Readonly<Record<AudiencePersona, string>> = {
  EXECUTIVE: "Tie the analogy directly to revenue, risk, delivery timeline, or operating cost.",
  CLINICIAN: "Frame the analogy around patient safety, chart accuracy, triage speed, and workflow burden.",
  PRODUCT_MANAGER: "Highlight user-facing impact, scope trade-offs, and measurable adoption outcomes.",
  BOARD_MEMBER: "Focus on governance, resilience, regulatory exposure, and long-term capital efficiency.",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildGenericAnalogy(term: string, persona: AudiencePersona): string {
  if (persona === "CLINICIAN") {
    return `a specialized technical step (${term}) that safeguards clinical workflow accuracy and reliability`;
  }
  if (persona === "BOARD_MEMBER") {
    return `an internal technical safeguard (${term}) designed to manage operational risk at scale`;
  }
  return `a specialized technical mechanism (${term}) described in terms of its plain business outcome`;
}

export function evaluateJargonExplanation(
  input: CreateJargonTranslatorDrillInput,
  degraded: boolean,
): JargonTranslatorResult {
  const words = input.explanationText
    .split(/\s+/)
    .map((w) => w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ""))
    .filter((w) => w.length > 0);
  const totalWords = Math.max(words.length, 1);

  const sentences = input.explanationText
    .split(/[.!?]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const avgWordsPerSentence = Math.round((totalWords / Math.max(sentences.length, 1)) * 10) / 10;

  const lowerText = input.explanationText.toLowerCase();
  const termSet = new Set<string>(Object.keys(JARGON_ANALOGIES));
  for (const extra of input.extraJargonTerms) {
    termSet.add(extra.toLowerCase());
  }

  const analogyRewrites: JargonAnalogyRewrite[] = [];
  let jargonTermHits = 0;

  for (const term of termSet) {
    const pattern = new RegExp(`\\b${escapeRegExp(term)}\\b`, "gi");
    const matches = lowerText.match(pattern);
    if (matches && matches.length > 0) {
      jargonTermHits += matches.length;
      analogyRewrites.push({
        term,
        occurrenceCount: matches.length,
        plainLanguageAnalogy:
          JARGON_ANALOGIES[term] ?? buildGenericAnalogy(term, input.audiencePersona),
        audienceNote: AUDIENCE_NOTES[input.audiencePersona],
      });
    }
  }

  analogyRewrites.sort((a, b) => b.occurrenceCount - a.occurrenceCount || a.term.localeCompare(b.term));

  const jargonDensityPct = Math.round(Math.min(100, (jargonTermHits / totalWords) * 100) * 10) / 10;

  let score = 5;
  if (jargonDensityPct >= 4) score -= 1;
  if (jargonDensityPct >= 10) score -= 1;
  if (jargonDensityPct >= 18) score -= 1;
  if (jargonDensityPct >= 28) score -= 1;
  if (avgWordsPerSentence > 30 && score > 1) score -= 1;
  const clarityScore1To5 = Math.max(1, Math.min(5, Math.round(score)));

  const readabilityGrade: JargonTranslatorResult["readabilityGrade"] =
    clarityScore1To5 >= 4 ? "PLAIN" : clarityScore1To5 === 3 ? "MIXED" : "DENSE";

  const flaggedJargonTerms = analogyRewrites.map((item) => item.term);
  const drillSnapshotSha256 = sha256Hex(
    `${input.topic}|${input.audiencePersona}|${jargonDensityPct}|${clarityScore1To5}|${flaggedJargonTerms.join(",")}`,
  );

  return {
    topic: input.topic,
    audiencePersona: input.audiencePersona,
    totalWords,
    jargonTermHits,
    jargonDensityPct,
    clarityScore1To5,
    avgWordsPerSentence,
    readabilityGrade,
    flaggedJargonTerms,
    analogyRewrites,
    drillSnapshotSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F60HandlerDeps) {
  return deps?.repo ?? new PrismaJargonTranslatorDrillRepository();
}

function getLedger(deps?: F60HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F60HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: JargonTranslatorDrillRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    audiencePersona: row.audiencePersona,
    clarityScore1To5: row.clarityScore1To5,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF60List(
  request: Request,
  deps?: F60HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F60_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F60_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF60Create(
  request: Request,
  deps?: F60HandlerDeps,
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
          message: "Tenant rate limit exceeded for jargon translator drill",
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

  const parsed = CreateJargonTranslatorDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid jargon translator drill payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted jargon translator drill cannot be resurrected" } },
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
      F60_EVENT_TYPE,
      F60_EVENT_SOURCE,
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

  const result = evaluateJargonExplanation(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.clarityScore1To5 >= 4
      ? "CLEAR_FOR_AUDIENCE"
      : "NEEDS_SIMPLIFICATION";
  const auditChecksum = computeChainedAuditChecksum(
    F60_GENESIS_CHECKSUM,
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
    audiencePersona: result.audiencePersona,
    clarityScore1To5: result.clarityScore1To5,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F60_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F60_EVENT_TYPE,
    F60_EVENT_SOURCE,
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

export async function handleF60Get(
  request: Request,
  id: string,
  deps?: F60HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Jargon translator drill not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF60Patch(
  request: Request,
  id: string,
  deps?: F60HandlerDeps,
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

  const parsed = PatchJargonTranslatorDrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid jargon translator drill patch payload",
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
      { error: { code: "NOT_FOUND", message: "Jargon translator drill not found" } },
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
  const nextPersona = parsed.data.audiencePersona ?? existing.audiencePersona;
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
    audiencePersona: nextPersona,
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
    F60_EVENT_TYPE,
    F60_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF60Delete(
  request: Request,
  id: string,
  deps?: F60HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Jargon translator drill not found" } },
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

export async function handleF60Stream(
  request: Request,
  id: string,
  deps?: F60HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Jargon translator drill not found" } },
      404,
    );
  }

  const event = buildCloudEvent(
    F60_EVENT_TYPE,
    F60_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}
