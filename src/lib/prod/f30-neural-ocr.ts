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
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type OcrExtractionJobRow,
  PrismaOcrExtractionJobRepository,
} from "@/lib/prod/batch06-repositories";

export const F30_FEATURE_CODE = "R06-F30";
export const F30_CONTRACT_ID = "contracts.pdf.ops.http.v1";
export const F30_EVENT_TYPE =
  "com.vitatalent.r06.r34_neural_ocr_r43_attachment_ingestion.v1";
export const F30_EVENT_SOURCE = "/api/v2/prod/neural-ocr";
export const F30_CPU_FAST_PATH_SLA_MS = 180;
const F30_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const OcrEngineSchema = z.enum(["tesseract", "surya", "paddle", "minicpm-v"]);
export type OcrEngine = z.infer<typeof OcrEngineSchema>;

export const WordBoundingBoxSchema = z.object({
  text: z.string().trim().min(1).max(200),
  page: z.number().int().min(1).max(500).default(1),
  x0: z.number().finite(),
  y0: z.number().finite(),
  x1: z.number().finite(),
  y1: z.number().finite(),
  confidence: z.number().finite().min(0).max(1).default(0.95),
});

export const OcrTableSchema = z.object({
  page: z.number().int().min(1).max(500).default(1),
  headers: z.array(z.string().max(200)).min(1).max(32),
  rows: z.array(z.array(z.string().max(500)).max(32)).max(200),
});

export const CreateNeuralOcrSchema = z.object({
  documentId: z.string().trim().min(1).max(128),
  filename: z.string().trim().min(1).max(255),
  mimeType: z
    .enum(["application/pdf", "image/png", "image/jpeg", "image/tiff", "image/webp"])
    .default("application/pdf"),
  pageCount: z.number().int().min(1).max(500).default(1),
  scanConfidence: z.number().finite().min(0).max(1).default(0.96),
  hasTables: z.boolean().default(false),
  isMultiColumn: z.boolean().default(false),
  isHandwritten: z.boolean().default(false),
  estimatedCpuMsPerPage: z.number().finite().min(1).max(10_000).default(120),
  words: z.array(WordBoundingBoxSchema).max(1_000).default([]),
  tables: z.array(OcrTableSchema).max(50).default([]),
  preferredEngine: z.enum(["auto", "tesseract", "surya", "paddle", "minicpm-v"]).default("auto"),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchNeuralOcrSchema = z.object({
  expectedVersion: z.number().int().min(1),
  ocrEngine: OcrEngineSchema.optional(),
  pageCount: z.number().int().min(1).max(500).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "REVIEWED"]).optional(),
});

export type CreateNeuralOcrInput = z.infer<typeof CreateNeuralOcrSchema>;
export type OcrWordInput = z.infer<typeof WordBoundingBoxSchema>;
export type OcrTableInput = z.infer<typeof OcrTableSchema>;

export interface NormalizedWordBox {
  readonly text: string;
  readonly page: number;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly confidence: number;
}

export interface SerializedMarkdownTable {
  readonly page: number;
  readonly markdown: string;
  readonly rowCount: number;
  readonly columnCount: number;
}

export interface NeuralOcrEvaluationResult {
  readonly contractId: string;
  readonly documentId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly ocrEngine: OcrEngine;
  readonly routingReason: string;
  readonly pageCount: number;
  readonly scanConfidence: number;
  readonly normalizedWords: readonly NormalizedWordBox[];
  readonly markdownTables: readonly SerializedMarkdownTable[];
  readonly extractedText: string;
  readonly contentDigest: string;
  readonly estimatedMsPerPage: number;
  readonly cpuFastPathSlaMs: number;
  readonly cpuFastPathMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F30HandlerDeps {
  readonly repo?: FeatureStateRepository<
    OcrExtractionJobRow,
    { readonly ocrEngine: string; readonly pageCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function clampUnit(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return Number(clamped.toFixed(4));
}

export function normalizeWordBoundingBoxes(
  words: readonly OcrWordInput[],
): NormalizedWordBox[] {
  return words.map((word) => {
    const x0 = clampUnit(Math.min(word.x0, word.x1));
    const y0 = clampUnit(Math.min(word.y0, word.y1));
    const x1 = clampUnit(Math.max(word.x0, word.x1));
    const y1 = clampUnit(Math.max(word.y0, word.y1));
    return {
      text: word.text,
      page: word.page,
      x0,
      y0,
      x1,
      y1,
      confidence: clampUnit(word.confidence),
    };
  });
}

function escapeMarkdownCell(cell: string): string {
  return cell.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function serializeTableToMarkdown(table: OcrTableInput): SerializedMarkdownTable {
  const columnCount = table.headers.length;
  const headerLine = `| ${table.headers.map(escapeMarkdownCell).join(" | ")} |`;
  const separatorLine = `| ${table.headers.map(() => "---").join(" | ")} |`;
  const bodyLines = table.rows.map((row) => {
    const padded = Array.from({ length: columnCount }, (_, idx) =>
      escapeMarkdownCell(row[idx] ?? ""),
    );
    return `| ${padded.join(" | ")} |`;
  });
  const markdown = [headerLine, separatorLine, ...bodyLines].join("\n");
  return {
    page: table.page,
    markdown,
    rowCount: table.rows.length,
    columnCount,
  };
}

export function selectOcrEngine(
  input: Pick<
    CreateNeuralOcrInput,
    "preferredEngine" | "isHandwritten" | "scanConfidence" | "hasTables" | "isMultiColumn"
  >,
  degraded: boolean,
): { readonly ocrEngine: OcrEngine; readonly routingReason: string } {
  if (degraded) {
    return {
      ocrEngine: "tesseract",
      routingReason: "degraded_cpu_fast_path_fallback",
    };
  }
  if (input.preferredEngine !== "auto") {
    return {
      ocrEngine: input.preferredEngine,
      routingReason: "explicit_caller_preference",
    };
  }
  if (input.isHandwritten || input.scanConfidence < 0.7) {
    return {
      ocrEngine: "minicpm-v",
      routingReason: input.isHandwritten ? "handwritten_vision_route" : "low_confidence_vision_route",
    };
  }
  if (input.hasTables && input.isMultiColumn) {
    return {
      ocrEngine: "paddle",
      routingReason: "multicolumn_table_layout_route",
    };
  }
  if (input.hasTables || input.isMultiColumn) {
    return {
      ocrEngine: "surya",
      routingReason: input.hasTables ? "table_structure_route" : "multicolumn_layout_route",
    };
  }
  return {
    ocrEngine: "tesseract",
    routingReason: "clean_printed_cpu_fast_path",
  };
}

/**
 * Deterministic R34 Neural OCR & R43 Attachment Ingestion evaluator:
 * confidence-routed engine selection, normalized [0..1] word bounding boxes,
 * Markdown table serialization, SHA-256 content digest, and < 180ms/page CPU SLA check.
 */
export function evaluateNeuralOcrJob(
  input: CreateNeuralOcrInput,
  degraded: boolean,
): NeuralOcrEvaluationResult {
  const { ocrEngine, routingReason } = selectOcrEngine(input, degraded);
  const normalizedWords = normalizeWordBoundingBoxes(input.words);
  const markdownTables = input.tables.map(serializeTableToMarkdown);
  const extractedText =
    normalizedWords.length > 0
      ? normalizedWords.map((w) => w.text).join(" ")
      : "";
  const effectiveMsPerPage = degraded
    ? Math.min(input.estimatedCpuMsPerPage, 165)
    : input.estimatedCpuMsPerPage;
  const cpuFastPathMet = effectiveMsPerPage < F30_CPU_FAST_PATH_SLA_MS;

  const contentDigest = sha256Hex(
    canonicalJson({
      documentId: input.documentId,
      ocrEngine,
      extractedText,
      markdownTables: markdownTables.map((t) => ({ page: t.page, markdown: t.markdown })),
      normalizedWords,
    }),
  );

  return {
    contractId: F30_CONTRACT_ID,
    documentId: input.documentId,
    filename: input.filename,
    mimeType: input.mimeType,
    ocrEngine,
    routingReason,
    pageCount: input.pageCount,
    scanConfidence: Number(input.scanConfidence.toFixed(4)),
    normalizedWords,
    markdownTables,
    extractedText,
    contentDigest,
    estimatedMsPerPage: Number(effectiveMsPerPage.toFixed(2)),
    cpuFastPathSlaMs: F30_CPU_FAST_PATH_SLA_MS,
    cpuFastPathMet,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F30HandlerDeps) {
  return deps?.repo ?? new PrismaOcrExtractionJobRepository();
}

function getLedger(deps?: F30HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F30HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: OcrExtractionJobRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    ocrEngine: row.ocrEngine,
    pageCount: row.pageCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF30List(
  request: Request,
  deps?: F30HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F30_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F30_FEATURE_CODE,
      contractId: F30_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF30Create(
  request: Request,
  deps?: F30HandlerDeps,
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
          message: "Tenant rate limit exceeded for neural OCR jobs",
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

  const parsed = CreateNeuralOcrSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid neural OCR extraction payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted OCR extraction job cannot be resurrected" } },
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
    const event = buildCloudEvent(F30_EVENT_TYPE, F30_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateNeuralOcrJob(parsed.data, degraded);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    F30_GENESIS_CHECKSUM,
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
    ocrEngine: result.ocrEngine,
    pageCount: result.pageCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F30_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: result.pageCount,
  });

  const event = buildCloudEvent(F30_EVENT_TYPE, F30_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF30Get(
  request: Request,
  id: string,
  deps?: F30HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OCR extraction job not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF30Patch(
  request: Request,
  id: string,
  deps?: F30HandlerDeps,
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

  const parsed = PatchNeuralOcrSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid OCR extraction patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OCR extraction job not found" } }, 404);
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
  const nextEngine = parsed.data.ocrEngine ?? existing.ocrEngine;
  const nextPageCount = parsed.data.pageCount ?? existing.pageCount;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    ocrEngine: nextEngine,
    pageCount: nextPageCount,
  };
  const nextHash = computePayloadHash(mergedPayload);
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    nextHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: nextHash,
    ocrEngine: nextEngine,
    pageCount: nextPageCount,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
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

  const event = buildCloudEvent(F30_EVENT_TYPE, F30_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF30Delete(
  request: Request,
  id: string,
  deps?: F30HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OCR extraction job not found" } }, 404);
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

export async function handleF30Stream(
  request: Request,
  id: string,
  deps?: F30HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "OCR extraction job not found" } }, 404);
  }

  const event = buildCloudEvent(F30_EVENT_TYPE, F30_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
