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
  type DocumentExportJobRow,
  PrismaDocumentExportJobRepository,
} from "@/lib/prod/batch05-repositories";

export const F24_FEATURE_CODE = "R06-F24";
export const F24_CONTRACT_ID = "contracts.pdf.render.http.v1";
export const F24_EVENT_TYPE =
  "com.vitatalent.r06.r01_deterministic_pdf_branded_report_export.v1";
export const F24_EVENT_SOURCE = "/api/v2/prod/pdf-export";
const F24_GENESIS_CHECKSUM = "0".repeat(64);
const F24_RENDER_SLA_MS = 900;
const F24_DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const PageSizeSchema = z.enum(["A4", "LETTER"]);
const PdfProfileSchema = z.enum(["PDF/A-1b", "PDF/A-2b", "PDF/A-3b"]);

const MarginsSchema = z.object({
  top: z.number().min(5).max(50).default(18),
  right: z.number().min(5).max(50).default(16),
  bottom: z.number().min(5).max(50).default(18),
  left: z.number().min(5).max(50).default(16),
});

const BrandingSchema = z.object({
  organizationName: z.string().trim().min(1).max(120),
  primaryColorHex: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#0F172A"),
  headerText: z.string().trim().max(180).optional(),
  footerText: z.string().trim().max(180).optional(),
  watermarkText: z.string().trim().max(80).optional(),
});

const TemplateBlockSchema = z.object({
  id: z.string().trim().min(1).max(80),
  type: z.enum(["heading", "paragraph", "table", "kpi", "page_break"]),
  content: z.string().max(4000).default(""),
  level: z.number().int().min(1).max(4).optional(),
  rows: z.array(z.array(z.string().max(500)).min(1).max(12)).max(100).optional(),
});

export const CreatePdfExportSchema = z.object({
  templateKey: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  pageSize: PageSizeSchema.default("A4"),
  pdfProfile: PdfProfileSchema.default("PDF/A-2b"),
  marginsMm: MarginsSchema.default({ top: 18, right: 16, bottom: 18, left: 16 }),
  branding: BrandingSchema,
  blocks: z.array(TemplateBlockSchema).min(1).max(200),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchPdfExportSchema = z.object({
  expectedVersion: z.number().int().min(1),
  templateKey: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  footerText: z.string().trim().max(180).optional(),
  status: z
    .enum(["ACTIVE", "DEGRADED_ACTIVE", "RENDERED", "REVIEWED", "ARCHIVED"])
    .optional(),
});

export type CreatePdfExportInput = z.infer<typeof CreatePdfExportSchema>;

export interface PlannedAstNode {
  readonly id: string;
  readonly type: "heading" | "paragraph" | "table" | "kpi" | "page_break";
  readonly page: number;
  readonly estimatedHeightMm: number;
  readonly escapedHtml: string;
}

export interface PdfLayoutPlan {
  readonly pageSize: "A4" | "LETTER";
  readonly pageWidthMm: number;
  readonly pageHeightMm: number;
  readonly printableWidthMm: number;
  readonly printableHeightMm: number;
  readonly marginsMm: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
  readonly pageCount: number;
  readonly pageBreaksAfterBlockIds: readonly string[];
}

export interface PdfBrandMetadata {
  readonly organizationNameEscaped: string;
  readonly primaryColorHex: string;
  readonly headerHtml: string;
  readonly footerHtml: string;
  readonly watermarkHtml: string | null;
}

export interface PdfExportEvaluation {
  readonly contractId: string;
  readonly templateKey: string;
  readonly titleEscaped: string;
  readonly pdfProfile: "PDF/A-1b" | "PDF/A-2b" | "PDF/A-3b";
  readonly pageCount: number;
  readonly layout: PdfLayoutPlan;
  readonly brandMetadata: PdfBrandMetadata;
  readonly astNodes: readonly PlannedAstNode[];
  readonly htmlDocument: string;
  readonly pdfDigest: string;
  readonly renderMs: number;
  readonly slaThresholdMs: number;
  readonly slaCompliant: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F24HandlerDeps {
  readonly repo?: FeatureStateRepository<
    DocumentExportJobRow,
    { readonly templateKey: string; readonly pageCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const PAGE_DIMENSIONS_MM: Readonly<Record<"A4" | "LETTER", { readonly w: number; readonly h: number }>> = {
  A4: { w: 210, h: 297 },
  LETTER: { w: 216, h: 279 },
};

/**
 * Strict XSS-safe HTML escaping for untrusted template content and branding text.
 */
export function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("/", "&#x2F;");
}

function estimateBlockHeightMm(block: CreatePdfExportInput["blocks"][number]): number {
  switch (block.type) {
    case "page_break":
      return 0;
    case "heading":
      return block.level === 1 ? 16 : 12;
    case "kpi":
      return 22;
    case "table": {
      const rowCount = block.rows?.length ?? 1;
      return Math.min(240, 10 + rowCount * 7.5);
    }
    case "paragraph":
    default: {
      const lines = Math.max(1, Math.ceil(block.content.length / 88));
      return Math.min(240, lines * 5.2 + 4);
    }
  }
}

function serializeBlockHtml(block: CreatePdfExportInput["blocks"][number]): string {
  const safeId = escapeHtml(block.id);
  const safeContent = escapeHtml(block.content);
  switch (block.type) {
    case "page_break":
      return `<div data-block-id="${safeId}" class="page-break"></div>`;
    case "heading": {
      const tag = `h${block.level ?? 2}`;
      return `<${tag} data-block-id="${safeId}">${safeContent}</${tag}>`;
    }
    case "kpi":
      return `<div data-block-id="${safeId}" class="kpi-card">${safeContent}</div>`;
    case "table": {
      const rows = (block.rows ?? [])
        .map(
          (row) =>
            `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`,
        )
        .join("");
      return `<table data-block-id="${safeId}"><tbody>${rows}</tbody></table>`;
    }
    case "paragraph":
    default:
      return `<p data-block-id="${safeId}">${safeContent}</p>`;
  }
}

/**
 * Deterministic template-to-HTML/AST serializer, page/margin planner,
 * branded header/footer generator, and SHA-256 PDF/A digest calculator.
 */
export function evaluatePdfExportJob(
  input: CreatePdfExportInput,
  degraded: boolean,
): PdfExportEvaluation {
  const startedAt = performance.now();
  const dims = PAGE_DIMENSIONS_MM[input.pageSize];
  const headerReserveMm = 12;
  const footerReserveMm = 12;
  const printableWidthMm = Number((dims.w - input.marginsMm.left - input.marginsMm.right).toFixed(2));
  const printableHeightMm = Number(
    Math.max(40, dims.h - input.marginsMm.top - input.marginsMm.bottom - headerReserveMm - footerReserveMm).toFixed(2),
  );

  const safeOrg = escapeHtml(input.branding.organizationName);
  const safeTitle = escapeHtml(input.title);
  const safeHeaderText = escapeHtml(input.branding.headerText ?? input.branding.organizationName);
  const safeFooterText = escapeHtml(input.branding.footerText ?? `Generated under ${input.pdfProfile}`);
  const watermarkHtml = input.branding.watermarkText
    ? `<div class="watermark">${escapeHtml(input.branding.watermarkText)}</div>`
    : null;

  const brandMetadata: PdfBrandMetadata = {
    organizationNameEscaped: safeOrg,
    primaryColorHex: input.branding.primaryColorHex,
    headerHtml: `<header style="color:${input.branding.primaryColorHex}"><span>${safeHeaderText}</span></header>`,
    footerHtml: `<footer><span>${safeFooterText}</span></footer>`,
    watermarkHtml,
  };

  let currentPage = 1;
  let usedHeightMm = 0;
  const pageBreaksAfterBlockIds: string[] = [];
  const astNodes: PlannedAstNode[] = [];

  for (const block of input.blocks) {
    if (block.type === "page_break") {
      pageBreaksAfterBlockIds.push(block.id);
      astNodes.push({
        id: block.id,
        type: block.type,
        page: currentPage,
        estimatedHeightMm: 0,
        escapedHtml: serializeBlockHtml(block),
      });
      currentPage += 1;
      usedHeightMm = 0;
      continue;
    }

    const blockHeightMm = estimateBlockHeightMm(block);
    if (usedHeightMm > 0 && usedHeightMm + blockHeightMm > printableHeightMm) {
      currentPage += 1;
      usedHeightMm = 0;
    }

    astNodes.push({
      id: block.id,
      type: block.type,
      page: currentPage,
      estimatedHeightMm: Number(blockHeightMm.toFixed(2)),
      escapedHtml: serializeBlockHtml(block),
    });
    usedHeightMm += blockHeightMm;
  }

  const pageCount = Math.max(1, currentPage);
  const layout: PdfLayoutPlan = {
    pageSize: input.pageSize,
    pageWidthMm: dims.w,
    pageHeightMm: dims.h,
    printableWidthMm,
    printableHeightMm,
    marginsMm: {
      top: input.marginsMm.top,
      right: input.marginsMm.right,
      bottom: input.marginsMm.bottom,
      left: input.marginsMm.left,
    },
    pageCount,
    pageBreaksAfterBlockIds,
  };

  const bodyHtml = astNodes.map((node) => node.escapedHtml).join("\n");
  const modeTag = degraded ? "degraded-fast-path" : "full-pdfa";
  const htmlDocument = [
    `<!doctype html>`,
    `<html lang="en" data-pdf-profile="${escapeHtml(input.pdfProfile)}" data-mode="${modeTag}">`,
    `<head><meta charset="utf-8" /><title>${safeTitle}</title></head>`,
    `<body>`,
    brandMetadata.headerHtml,
    brandMetadata.watermarkHtml ?? "",
    `<main data-template-key="${escapeHtml(input.templateKey)}" data-pages="${pageCount}">`,
    bodyHtml,
    `</main>`,
    brandMetadata.footerHtml,
    `</body></html>`,
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  const pdfDigest = sha256Hex(
    canonicalJson({
      contractId: F24_CONTRACT_ID,
      templateKey: input.templateKey,
      pdfProfile: input.pdfProfile,
      layout,
      brandMetadata,
      htmlDocument,
    }),
  );

  const renderMs = Number((performance.now() - startedAt).toFixed(3));
  const slaThresholdMs = degraded ? F24_DEGRADED_SLA_MS : F24_RENDER_SLA_MS;

  return {
    contractId: F24_CONTRACT_ID,
    templateKey: input.templateKey,
    titleEscaped: safeTitle,
    pdfProfile: input.pdfProfile,
    pageCount,
    layout,
    brandMetadata,
    astNodes,
    htmlDocument,
    pdfDigest,
    renderMs,
    slaThresholdMs,
    slaCompliant: renderMs < slaThresholdMs,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F24HandlerDeps) {
  return deps?.repo ?? new PrismaDocumentExportJobRepository();
}

function getLedger(deps?: F24HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F24HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: DocumentExportJobRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    templateKey: row.templateKey,
    pageCount: row.pageCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF24List(
  request: Request,
  deps?: F24HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F24_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F24_FEATURE_CODE,
      contractId: F24_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF24Create(
  request: Request,
  deps?: F24HandlerDeps,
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
          message: "Tenant rate limit exceeded for PDF export jobs",
          retryable: true,
          degraded_fallback_used: false,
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

  const parsed = CreatePdfExportSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid PDF export payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted PDF export job cannot be resurrected" } },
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
      F24_EVENT_TYPE,
      F24_EVENT_SOURCE,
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

  const result = evaluatePdfExportJob(parsed.data, degraded);
  const status = degraded ? "DEGRADED_ACTIVE" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F24_GENESIS_CHECKSUM,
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
    templateKey: parsed.data.templateKey,
    pageCount: result.pageCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F24_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.pageCount),
  });

  const event = buildCloudEvent(
    F24_EVENT_TYPE,
    F24_EVENT_SOURCE,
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

export async function handleF24Get(
  request: Request,
  id: string,
  deps?: F24HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "PDF export job not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF24Patch(
  request: Request,
  id: string,
  deps?: F24HandlerDeps,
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

  const parsed = PatchPdfExportSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid PDF export patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "PDF export job not found" } }, 404);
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
  const nextTemplateKey = parsed.data.templateKey ?? existing.templateKey;
  const existingPayload = existing.payloadJson as Record<string, unknown>;
  const existingBranding = (existingPayload.branding ?? {}) as Record<string, unknown>;
  const mergedPayload: Record<string, unknown> = {
    ...existingPayload,
    templateKey: nextTemplateKey,
    ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
    ...(parsed.data.footerText !== undefined
      ? { branding: { ...existingBranding, footerText: parsed.data.footerText } }
      : {}),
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
    templateKey: nextTemplateKey,
    pageCount: existing.pageCount,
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

  const event = buildCloudEvent(
    F24_EVENT_TYPE,
    F24_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF24Delete(
  request: Request,
  id: string,
  deps?: F24HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "PDF export job not found" } }, 404);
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

export async function handleF24Stream(
  request: Request,
  id: string,
  deps?: F24HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "PDF export job not found" } }, 404);
  }

  const event = buildCloudEvent(
    F24_EVENT_TYPE,
    F24_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}
