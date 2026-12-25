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
  type CompanyIntelDossierRow,
  PrismaCompanyIntelDossierRepository,
} from "@/lib/prod/batch10-repositories";

export const F46_FEATURE_CODE = "R06-F46";
export const F46_EVENT_TYPE = "com.vitatalent.r06.company_eng_blog_10k_dossier.v1";
export const F46_EVENT_SOURCE = "/api/v2/prod/company-intel-dossier";
const F46_GENESIS_CHECKSUM = "0".repeat(64);
export const F46_BUILD_SLA_MS = 30_000;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const BLOCKED_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "169.254.169.254"]);

function isSafeHttpsSourceUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (BLOCKED_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal")) {
      return false;
    }
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

const SourceDocumentSchema = z.object({
  url: z
    .string()
    .url()
    .refine(isSafeHttpsSourceUrl, { message: "Source URL must be a public HTTPS URL" }),
  kind: z.enum(["eng_blog", "sec_10k", "product_launch", "architecture_talk"]),
  title: z.string().trim().min(3).max(160),
  excerpt: z.string().trim().min(10).max(2000),
});

export const CreateCompanyIntelDossierSchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  companyTicker: z
    .string()
    .trim()
    .min(1)
    .max(12)
    .regex(/^[A-Za-z0-9.-]+$/),
  sources: z.array(SourceDocumentSchema).min(1).max(20),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCompanyIntelDossierSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["COMPILED", "VERIFIED", "STALE", "DEGRADED_CACHE"]).optional(),
});

export type CreateCompanyIntelDossierInput = z.infer<typeof CreateCompanyIntelDossierSchema>;

export interface CitedClaim {
  readonly claimId: string;
  readonly category: "tech_stack" | "earnings_risk" | "recent_launch";
  readonly statement: string;
  readonly citationUrl: string;
  readonly sourceKind: string;
}

export interface CompanyIntelDossierResult {
  readonly companyName: string;
  readonly companyTicker: string;
  readonly citedClaims: readonly CitedClaim[];
  readonly citationCoveragePct: number;
  readonly allClaimsCitedVerified: boolean;
  readonly citationManifestSha256: string;
  readonly buildSlaMs: number;
  readonly buildWithinSla: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F46HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CompanyIntelDossierRow,
    { readonly companyTicker: string; readonly citedClaimsCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function compileCompanyIntelDossier(
  input: CreateCompanyIntelDossierInput,
  degraded: boolean,
  elapsedMs: number,
): CompanyIntelDossierResult {
  const sources = degraded ? input.sources.slice(0, 2) : input.sources;
  const citedClaims: CitedClaim[] = sources.map((src, idx) => {
    const category: CitedClaim["category"] =
      src.kind === "sec_10k"
        ? "earnings_risk"
        : src.kind === "product_launch"
          ? "recent_launch"
          : "tech_stack";
    const summary = src.excerpt.split(/[.!?]/)[0]?.trim() || src.title;
    return {
      claimId: `claim-${idx + 1}`,
      category,
      statement: `${src.title}: ${summary}`,
      citationUrl: src.url,
      sourceKind: src.kind,
    };
  });

  const validCitedCount = citedClaims.filter((c) => isSafeHttpsSourceUrl(c.citationUrl)).length;
  const citationCoveragePct =
    citedClaims.length === 0 ? 0 : Math.round((validCitedCount / citedClaims.length) * 100);
  const citationManifestSha256 = sha256Hex(
    citedClaims.map((c) => `${c.claimId}|${c.category}|${c.citationUrl}`).join("\n"),
  );

  return {
    companyName: input.companyName,
    companyTicker: input.companyTicker.toUpperCase(),
    citedClaims,
    citationCoveragePct,
    allClaimsCitedVerified: citationCoveragePct === 100 && citedClaims.length > 0,
    citationManifestSha256,
    buildSlaMs: F46_BUILD_SLA_MS,
    buildWithinSla: elapsedMs < F46_BUILD_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F46HandlerDeps) {
  return deps?.repo ?? new PrismaCompanyIntelDossierRepository();
}

function getLedger(deps?: F46HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F46HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CompanyIntelDossierRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    companyTicker: row.companyTicker,
    citedClaimsCount: row.citedClaimsCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF46List(
  request: Request,
  deps?: F46HandlerDeps,
): Promise<NextResponse> {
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

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F46_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F46_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF46Create(
  request: Request,
  deps?: F46HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for company dossier" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateCompanyIntelDossierSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid company intel dossier payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted company intel dossier cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F46_EVENT_TYPE, F46_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = compileCompanyIntelDossier(parsed.data, degraded, performance.now() - startMs);
  const status = degraded ? "DEGRADED_CACHE" : "COMPILED";
  const auditChecksum = computeChainedAuditChecksum(
    F46_GENESIS_CHECKSUM,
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
    companyTicker: result.companyTicker,
    citedClaimsCount: result.citedClaims.length,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F46_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F46_EVENT_TYPE, F46_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF46Get(
  request: Request,
  id: string,
  deps?: F46HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Company intel dossier not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF46Patch(
  request: Request,
  id: string,
  deps?: F46HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = PatchCompanyIntelDossierSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid company intel dossier patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Company intel dossier not found" } }, 404);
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
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F46_EVENT_TYPE, F46_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF46Delete(
  request: Request,
  id: string,
  deps?: F46HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Company intel dossier not found" } }, 404);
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

export async function handleF46Stream(
  request: Request,
  id: string,
  deps?: F46HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Company intel dossier not found" } }, 404);
  }

  const event = buildCloudEvent(F46_EVENT_TYPE, F46_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
