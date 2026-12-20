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
  PrismaReferenceBriefPackRepository,
  type ReferenceBriefPackRow,
} from "@/lib/prod/batch14-repositories";

export const F68_FEATURE_CODE = "R06-F68";
export const F68_EVENT_TYPE = "com.vitatalent.r06.reference_prep_backchannel_brief_pack.v1";
export const F68_EVENT_SOURCE = "/api/v2/prod/reference-brief-pack";
const F68_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const ReferenceInputSchema = z.object({
  name: z.string().trim().min(2).max(120),
  relationship: z.string().trim().min(2).max(120),
  sharedWins: z.array(z.string().trim().min(3).max(240)).min(1).max(12),
});

export const CreateReferenceBriefPackSchema = z.object({
  targetRole: z.string().trim().min(2).max(120),
  companyName: z.string().trim().min(2).max(120),
  loopThemes: z.array(z.string().trim().min(2).max(80)).min(1).max(12),
  references: z.array(ReferenceInputSchema).min(1).max(10),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchReferenceBriefPackSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["DRAFT", "READY", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateReferenceBriefPackInput = z.infer<typeof CreateReferenceBriefPackSchema>;

export interface TalkingPointItem {
  readonly theme: string;
  readonly sharedWin: string;
  readonly suggestedPrompt: string;
  readonly emphasis: "PRIMARY" | "SUPPORTING";
}

export interface ReferenceBriefSheet {
  readonly referenceName: string;
  readonly relationship: string;
  readonly pageNumber: number;
  readonly alignedThemes: readonly string[];
  readonly talkingPoints: readonly TalkingPointItem[];
  readonly onePageSummary: string;
  readonly sheetDigestSha256: string;
}

export interface PdfExportManifest {
  readonly brand: string;
  readonly format: "PDF";
  readonly pageCount: number;
  readonly filename: string;
  readonly digestSha256: string;
  readonly pdfReady: boolean;
}

export interface ReferenceBriefPackResult {
  readonly targetRole: string;
  readonly companyName: string;
  readonly loopThemes: readonly string[];
  readonly referenceCount: number;
  readonly talkingPointsCount: number;
  readonly sheets: readonly ReferenceBriefSheet[];
  readonly pdfManifest: PdfExportManifest;
  readonly pdfReady: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F68HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ReferenceBriefPackRow,
    { readonly referenceCount: number; readonly talkingPointsCount: number }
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
    .filter((token) => token.length >= 3);
}

function matchBestTheme(
  sharedWin: string,
  loopThemes: readonly string[],
  fallbackIndex: number,
): { readonly theme: string; readonly matched: boolean } {
  const winTokens = new Set(tokenize(sharedWin));
  let bestTheme = loopThemes[fallbackIndex % loopThemes.length]!;
  let bestScore = 0;

  for (const theme of loopThemes) {
    const themeTokens = tokenize(theme);
    let score = 0;
    for (const token of themeTokens) {
      if (winTokens.has(token)) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestTheme = theme;
    }
  }

  return { theme: bestTheme, matched: bestScore > 0 };
}

function slugifySegment(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "brief";
}

export function buildReferenceBriefPack(
  input: CreateReferenceBriefPackInput,
  degraded: boolean,
): ReferenceBriefPackResult {
  const sheets: ReferenceBriefSheet[] = input.references.map((ref, refIndex) => {
    const talkingPoints: TalkingPointItem[] = ref.sharedWins.map((win, winIndex) => {
      if (degraded) {
        const theme = input.loopThemes[winIndex % input.loopThemes.length]!;
        return {
          theme,
          sharedWin: win,
          suggestedPrompt: `Share how we collaborated on: "${win}" (${theme}).`,
          emphasis: winIndex === 0 ? "PRIMARY" : "SUPPORTING",
        };
      }

      const match = matchBestTheme(win, input.loopThemes, refIndex + winIndex);
      return {
        theme: match.theme,
        sharedWin: win,
        suggestedPrompt: `When ${input.companyName} asks about ${match.theme} for the ${input.targetRole} loop, highlight: "${win}".`,
        emphasis: match.matched || winIndex === 0 ? "PRIMARY" : "SUPPORTING",
      };
    });

    const alignedThemes = Array.from(new Set(talkingPoints.map((tp) => tp.theme)));
    const onePageSummary = `1-page prep sheet for ${ref.name} (${ref.relationship}) supporting ${input.targetRole} at ${input.companyName}; covers ${alignedThemes.join(", ")}.`;
    const sheetDigestSha256 = sha256Hex(
      `${input.companyName}|${input.targetRole}|${ref.name}|${ref.relationship}|${talkingPoints
        .map((tp) => `${tp.theme}:${tp.sharedWin}:${tp.emphasis}`)
        .join("|")}`,
    );

    return {
      referenceName: ref.name,
      relationship: ref.relationship,
      pageNumber: refIndex + 1,
      alignedThemes,
      talkingPoints,
      onePageSummary,
      sheetDigestSha256,
    };
  });

  const talkingPointsCount = sheets.reduce((sum, sheet) => sum + sheet.talkingPoints.length, 0);
  const filename = `${slugifySegment(input.companyName)}-${slugifySegment(input.targetRole)}-reference-brief-pack.pdf`;
  const digestSha256 = sha256Hex(
    `${input.companyName}|${input.targetRole}|${input.loopThemes.join(",")}|${sheets
      .map((sheet) => `${sheet.pageNumber}:${sheet.sheetDigestSha256}`)
      .join(",")}`,
  );

  const pdfManifest: PdfExportManifest = {
    brand: "VitaTalent Reference-Prep Brief Pack",
    format: "PDF",
    pageCount: sheets.length,
    filename,
    digestSha256,
    pdfReady: true,
  };

  return {
    targetRole: input.targetRole,
    companyName: input.companyName,
    loopThemes: input.loopThemes,
    referenceCount: sheets.length,
    talkingPointsCount,
    sheets,
    pdfManifest,
    pdfReady: true,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F68HandlerDeps) {
  return deps?.repo ?? new PrismaReferenceBriefPackRepository();
}

function getLedger(deps?: F68HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F68HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ReferenceBriefPackRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    referenceCount: row.referenceCount,
    talkingPointsCount: row.talkingPointsCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF68List(
  request: Request,
  deps?: F68HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F68_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F68_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF68Create(
  request: Request,
  deps?: F68HandlerDeps,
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
          message: "Tenant rate limit exceeded for reference brief pack",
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

  const parsed = CreateReferenceBriefPackSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid reference brief pack payload",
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
            message: "Deleted reference brief pack cannot be resurrected",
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
      F68_EVENT_TYPE,
      F68_EVENT_SOURCE,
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

  const result = buildReferenceBriefPack(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "READY";
  const auditChecksum = computeChainedAuditChecksum(
    F68_GENESIS_CHECKSUM,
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
    referenceCount: result.referenceCount,
    talkingPointsCount: result.talkingPointsCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F68_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F68_EVENT_TYPE, F68_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF68Get(
  request: Request,
  id: string,
  deps?: F68HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Reference brief pack not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF68Patch(
  request: Request,
  id: string,
  deps?: F68HandlerDeps,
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

  const parsed = PatchReferenceBriefPackSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid reference brief pack patch payload",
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
      { error: { code: "NOT_FOUND", message: "Reference brief pack not found" } },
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

  const event = buildCloudEvent(F68_EVENT_TYPE, F68_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF68Delete(
  request: Request,
  id: string,
  deps?: F68HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Reference brief pack not found" } },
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

export async function handleF68Stream(
  request: Request,
  id: string,
  deps?: F68HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Reference brief pack not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F68_EVENT_TYPE, F68_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
