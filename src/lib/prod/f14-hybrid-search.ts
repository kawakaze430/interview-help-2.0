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
  PrismaSearchSyncCheckpointRepository,
  type SearchSyncCheckpointRow,
} from "@/lib/prod/batch03-repositories";

export const F14_FEATURE_CODE = "R06-F14";
export const F14_CONTRACT_ID = "contracts.search.hybrid.http.v1";
export const F14_OWNER_CODE = "OWN-07";
export const F14_EVENT_TYPE = "com.vitatalent.r06.r24_hybrid_lexical_vector_search_adapter.v1";
export const F14_EVENT_SOURCE = "/api/v2/prod/hybrid-search";
export const F14_P95_SLA_TARGET_MS = 45;
export const F14_DEGRADED_SLA_TARGET_MS = 500;
const F14_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const SearchDocumentSchema = z.object({
  docId: z.string().trim().min(1).max(128),
  tenantId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(240),
  content: z.string().trim().min(1).max(8_000),
  quantizedVector: z.array(z.number().int().min(-127).max(127)).min(1).max(1024).optional(),
  updatedAt: z.string().trim().min(1).max(64).optional(),
});

export const CreateHybridSearchSchema = z.object({
  indexName: z.string().trim().min(1).max(128),
  queryText: z.string().trim().min(1).max(500),
  queryVector: z.array(z.number().int().min(-127).max(127)).min(1).max(1024).optional(),
  documents: z.array(SearchDocumentSchema).min(1).max(500),
  topK: z.number().int().min(1).max(100).default(10),
  rrfK: z.number().int().min(1).max(200).default(60),
  bm25K1: z.number().min(0.1).max(5).default(1.5),
  bm25B: z.number().min(0).max(1).default(0.75),
  lexicalWeight: z.number().min(0).max(1).default(0.5),
  vectorWeight: z.number().min(0).max(1).default(0.5),
  previousWatermark: z.string().trim().min(1).max(128).optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchHybridSearchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  queryText: z.string().trim().min(1).max(500).optional(),
  topK: z.number().int().min(1).max(100).optional(),
  rrfK: z.number().int().min(1).max(200).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "SYNCED"]).optional(),
});

export type SearchDocumentInput = z.infer<typeof SearchDocumentSchema>;
export type CreateHybridSearchInput = z.infer<typeof CreateHybridSearchSchema>;

export interface HybridSearchHit {
  readonly docId: string;
  readonly title: string;
  readonly bm25Score: number;
  readonly lexicalRank: number | null;
  readonly cosineScore: number | null;
  readonly vectorRank: number | null;
  readonly rrfScore: number;
  readonly matchedSignals: readonly ("lexical" | "vector")[];
}

export interface HybridSearchExecutionResult {
  readonly contractId: typeof F14_CONTRACT_ID;
  readonly ownerCode: typeof F14_OWNER_CODE;
  readonly indexName: string;
  readonly queryText: string;
  readonly searchMode: "HYBRID_RRF" | "BM25_ONLY_DEGRADED";
  readonly tenantScopedDocsEvaluated: number;
  readonly filteredOutByTenant: number;
  readonly fusedHitCount: number;
  readonly fusedHits: readonly HybridSearchHit[];
  readonly syncCheckpointWatermark: string;
  readonly engineLatencyMs: number;
  readonly p95SlaTargetMs: number;
  readonly p95SlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
  readonly degradedSlaTargetMs: number;
}

export interface F14HandlerDeps {
  readonly repo?: FeatureStateRepository<
    SearchSyncCheckpointRow,
    { readonly indexName: string; readonly fusedHitCount: number }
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

export function computeQuantizedCosineSimilarity(
  queryVector: readonly number[],
  docVector: readonly number[],
): number {
  const dims = Math.min(queryVector.length, docVector.length);
  if (dims === 0) return 0;

  let dot = 0;
  let normQ = 0;
  let normD = 0;
  for (let i = 0; i < dims; i += 1) {
    const q = queryVector[i] ?? 0;
    const d = docVector[i] ?? 0;
    dot += q * d;
    normQ += q * q;
    normD += d * d;
  }
  if (normQ === 0 || normD === 0) return 0;
  return dot / (Math.sqrt(normQ) * Math.sqrt(normD));
}

export function generateSyncCheckpointWatermark(
  tenantId: string,
  indexName: string,
  previousWatermark: string | undefined,
  evaluatedDocIds: readonly string[],
): string {
  const sortedIds = [...evaluatedDocIds].sort().join(",");
  const material = `${tenantId}|${indexName}|${previousWatermark ?? "genesis"}|${sortedIds}`;
  return sha256Hex(material);
}

/**
 * Deterministic R24 Hybrid Lexical-Vector Search Adapter:
 * - Strict tenant-scoped corpus isolation before scoring.
 * - Okapi BM25 lexical scoring over tenant-scoped documents.
 * - Int8 quantized cosine similarity vector scoring (bypassed in degraded mode).
 * - Reciprocal Rank Fusion (RRF) ranking with deterministic tie-breaking.
 * - SHA-256 sync checkpoint watermark generation and < 45ms P95 SLA tracking.
 */
export function executeHybridSearch(
  input: CreateHybridSearchInput,
  authenticatedTenantId: string,
  degraded: boolean,
): HybridSearchExecutionResult {
  const engineStartMs = performance.now();

  const tenantDocs: SearchDocumentInput[] = [];
  let filteredOutByTenant = 0;
  for (const doc of input.documents) {
    if (doc.tenantId !== authenticatedTenantId) {
      filteredOutByTenant += 1;
      continue;
    }
    tenantDocs.push(doc);
  }

  const queryTerms = tokenize(input.queryText);
  const uniqueQueryTerms = Array.from(new Set(queryTerms));

  const tokenizedDocs = tenantDocs.map((doc) => {
    const tokens = tokenize(`${doc.title} ${doc.content}`);
    const termFreqs = new Map<string, number>();
    for (const token of tokens) {
      termFreqs.set(token, (termFreqs.get(token) ?? 0) + 1);
    }
    return {
      doc,
      length: tokens.length,
      termFreqs,
    };
  });

  const docCount = tokenizedDocs.length;
  const avgDocLength =
    docCount > 0
      ? tokenizedDocs.reduce((sum, item) => sum + item.length, 0) / docCount
      : 1;

  const docFreqs = new Map<string, number>();
  for (const term of uniqueQueryTerms) {
    let df = 0;
    for (const item of tokenizedDocs) {
      if ((item.termFreqs.get(term) ?? 0) > 0) {
        df += 1;
      }
    }
    docFreqs.set(term, df);
  }

  const bm25Scores = new Map<string, number>();
  for (const item of tokenizedDocs) {
    let score = 0;
    for (const term of uniqueQueryTerms) {
      const tf = item.termFreqs.get(term) ?? 0;
      if (tf === 0) continue;
      const df = docFreqs.get(term) ?? 0;
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
      const denom =
        tf + input.bm25K1 * (1 - input.bm25B + input.bm25B * (item.length / Math.max(avgDocLength, 1)));
      score += idf * ((tf * (input.bm25K1 + 1)) / Math.max(denom, 1e-9));
    }
    bm25Scores.set(item.doc.docId, Number(score.toFixed(6)));
  }

  const lexicalRanked = tokenizedDocs
    .filter((item) => (bm25Scores.get(item.doc.docId) ?? 0) > 0)
    .sort((a, b) => {
      const scoreDiff = (bm25Scores.get(b.doc.docId) ?? 0) - (bm25Scores.get(a.doc.docId) ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      return a.doc.docId.localeCompare(b.doc.docId);
    });

  const lexicalRanks = new Map<string, number>();
  lexicalRanked.forEach((item, idx) => {
    lexicalRanks.set(item.doc.docId, idx + 1);
  });

  const cosineScores = new Map<string, number>();
  const vectorRanks = new Map<string, number>();
  const vectorEnabled = !degraded && input.queryVector !== undefined && input.queryVector.length > 0;

  if (vectorEnabled && input.queryVector) {
    const vectorCandidates: { docId: string; cosine: number }[] = [];
    for (const doc of tenantDocs) {
      if (!doc.quantizedVector || doc.quantizedVector.length === 0) continue;
      const cosine = computeQuantizedCosineSimilarity(input.queryVector, doc.quantizedVector);
      const rounded = Number(cosine.toFixed(6));
      cosineScores.set(doc.docId, rounded);
      if (rounded > 0) {
        vectorCandidates.push({ docId: doc.docId, cosine: rounded });
      }
    }
    vectorCandidates.sort((a, b) => {
      const diff = b.cosine - a.cosine;
      if (diff !== 0) return diff;
      return a.docId.localeCompare(b.docId);
    });
    vectorCandidates.forEach((item, idx) => {
      vectorRanks.set(item.docId, idx + 1);
    });
  }

  const fusedCandidates: HybridSearchHit[] = [];
  for (const doc of tenantDocs) {
    const lexicalRank = lexicalRanks.get(doc.docId) ?? null;
    const vectorRank = vectorEnabled ? (vectorRanks.get(doc.docId) ?? null) : null;
    if (lexicalRank === null && vectorRank === null) continue;

    const matchedSignals: ("lexical" | "vector")[] = [];
    let rrfScore = 0;

    if (lexicalRank !== null) {
      matchedSignals.push("lexical");
      const lexContribution = degraded
        ? 1 / (input.rrfK + lexicalRank)
        : input.lexicalWeight / (input.rrfK + lexicalRank);
      rrfScore += lexContribution;
    }

    if (vectorRank !== null) {
      matchedSignals.push("vector");
      rrfScore += input.vectorWeight / (input.rrfK + vectorRank);
    }

    fusedCandidates.push({
      docId: doc.docId,
      title: doc.title,
      bm25Score: bm25Scores.get(doc.docId) ?? 0,
      lexicalRank,
      cosineScore: vectorEnabled ? (cosineScores.get(doc.docId) ?? null) : null,
      vectorRank,
      rrfScore: Number(rrfScore.toFixed(6)),
      matchedSignals,
    });
  }

  fusedCandidates.sort((a, b) => {
    const rrfDiff = b.rrfScore - a.rrfScore;
    if (rrfDiff !== 0) return rrfDiff;
    const bm25Diff = b.bm25Score - a.bm25Score;
    if (bm25Diff !== 0) return bm25Diff;
    return a.docId.localeCompare(b.docId);
  });

  const fusedHits = fusedCandidates.slice(0, input.topK);
  const syncCheckpointWatermark = generateSyncCheckpointWatermark(
    authenticatedTenantId,
    input.indexName,
    input.previousWatermark,
    tenantDocs.map((doc) => doc.docId),
  );
  const engineLatencyMs = measureLatencyMs(engineStartMs);

  return {
    contractId: F14_CONTRACT_ID,
    ownerCode: F14_OWNER_CODE,
    indexName: input.indexName,
    queryText: input.queryText,
    searchMode: degraded ? "BM25_ONLY_DEGRADED" : "HYBRID_RRF",
    tenantScopedDocsEvaluated: tenantDocs.length,
    filteredOutByTenant,
    fusedHitCount: fusedHits.length,
    fusedHits,
    syncCheckpointWatermark,
    engineLatencyMs,
    p95SlaTargetMs: F14_P95_SLA_TARGET_MS,
    p95SlaMet: engineLatencyMs < F14_P95_SLA_TARGET_MS,
    degradedFallbackUsed: degraded,
    degradedSlaTargetMs: F14_DEGRADED_SLA_TARGET_MS,
  };
}

function getRepo(deps?: F14HandlerDeps) {
  return deps?.repo ?? new PrismaSearchSyncCheckpointRepository();
}

function getLedger(deps?: F14HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F14HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: SearchSyncCheckpointRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    indexName: row.indexName,
    fusedHitCount: row.fusedHitCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF14List(request: Request, deps?: F14HandlerDeps): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  const rows = await getRepo(deps).list(auth.principal.tenantId, 50);
  const usageUnitsTotal = await getLedger(deps).sumUsage(auth.principal.tenantId, F14_FEATURE_CODE);
  return jsonNoStore(
    {
      contractId: F14_CONTRACT_ID,
      ownerCode: F14_OWNER_CODE,
      items: rows.map(serializeRow),
      count: rows.length,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF14Create(request: Request, deps?: F14HandlerDeps): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }

  const parsed = CreateHybridSearchSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid hybrid search payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore({ error: { code: "TENANT_MISMATCH", message: "Cross-tenant write forbidden." } }, 403);
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        { error: { code: "NOT_FOUND", message: "Deleted resource cannot be resurrected via idempotency replay." } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency-Key reused with different payload." } },
        409,
      );
    }
    const event = buildCloudEvent(F14_EVENT_TYPE, F14_EVENT_SOURCE, existing.id, serializeRow(existing));
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: measureLatencyMs(startMs),
      },
      200,
    );
  }

  const degraded = input.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  const searchResult = executeHybridSearch(input, auth.principal.tenantId, degraded);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    F14_GENESIS_CHECKSUM,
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
    indexName: input.indexName,
    fusedHitCount: searchResult.fusedHitCount,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: searchResult as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F14_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F14_EVENT_TYPE, F14_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF14Get(
  request: Request,
  id: string,
  deps?: F14HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Hybrid search checkpoint not found." } }, 404);
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF14Patch(
  request: Request,
  id: string,
  deps?: F14HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }

  const parsed = PatchHybridSearchSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Invalid PATCH payload.", issues: parsed.error.issues } },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Hybrid search checkpoint not found." } }, 404);
  }

  const prevPayload = (existing.payloadJson ?? {}) as Partial<CreateHybridSearchInput>;
  const prevResult = (existing.resultJson ?? {}) as Partial<HybridSearchExecutionResult>;

  const mergedInput: CreateHybridSearchInput = {
    indexName: prevPayload.indexName ?? existing.indexName,
    queryText: parsed.data.queryText ?? prevPayload.queryText ?? "search",
    queryVector: prevPayload.queryVector,
    documents: prevPayload.documents ?? [],
    topK: parsed.data.topK ?? prevPayload.topK ?? 10,
    rrfK: parsed.data.rrfK ?? prevPayload.rrfK ?? 60,
    bm25K1: prevPayload.bm25K1 ?? 1.5,
    bm25B: prevPayload.bm25B ?? 0.75,
    lexicalWeight: prevPayload.lexicalWeight ?? 0.5,
    vectorWeight: prevPayload.vectorWeight ?? 0.5,
    previousWatermark: prevResult.syncCheckpointWatermark ?? prevPayload.previousWatermark,
    simulateDegraded: prevPayload.simulateDegraded ?? existing.degradedFallbackUsed,
  };

  const searchResult = executeHybridSearch(
    mergedInput,
    auth.principal.tenantId,
    existing.degradedFallbackUsed,
  );
  const nextStatus = parsed.data.status ?? existing.status;
  const payloadHash = computePayloadHash(mergedInput);
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    payloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash,
    indexName: existing.indexName,
    fusedHitCount: searchResult.fusedHitCount,
    payloadJson: mergedInput as unknown as Prisma.InputJsonValue,
    resultJson: searchResult as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Optimistic lock expectedVersion mismatch." } },
      409,
    );
  }

  const event = buildCloudEvent(F14_EVENT_TYPE, F14_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF14Delete(
  request: Request,
  id: string,
  deps?: F14HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Hybrid search checkpoint not found." } }, 404);
  }

  return jsonNoStore(
    {
      id,
      deleted: true,
      usageRefunded: false,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF14Stream(
  request: Request,
  id: string,
  deps?: F14HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Hybrid search checkpoint not found." } }, 404);
  }

  const result = (row.resultJson ?? {}) as Partial<HybridSearchExecutionResult>;
  const events = [
    buildCloudEvent(F14_EVENT_TYPE, F14_EVENT_SOURCE, row.id, {
      stage: "SEARCH_INDEX_SYNCED",
      indexName: row.indexName,
      syncCheckpointWatermark: result.syncCheckpointWatermark ?? null,
      searchMode: result.searchMode ?? "HYBRID_RRF",
    }),
    buildCloudEvent(F14_EVENT_TYPE, F14_EVENT_SOURCE, row.id, {
      stage: "HYBRID_FUSION_COMPLETED",
      status: row.status,
      fusedHitCount: row.fusedHitCount,
      auditChecksum: row.auditChecksum,
    }),
  ];
  return createSseResponse(events);
}
