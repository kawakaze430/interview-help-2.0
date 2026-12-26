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
  type CultureSignalMatrixRow,
  PrismaCultureSignalMatrixRepository,
} from "@/lib/prod/batch16-repositories";

export const F76_FEATURE_CODE = "R06-F76";
export const F76_EVENT_TYPE = "com.vitatalent.r06.reverse_interview_culture_signal_tracker.v1";
export const F76_EVENT_SOURCE = "/api/v2/prod/culture-signal-tracker";
const F76_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const SignalTypeSchema = z.enum(["GREEN", "YELLOW", "RED"]);

export const InterviewerResponseSchema = z
  .object({
    question: z.string().trim().min(2).max(500),
    answer: z.string().trim().min(1).max(2000),
    signal: SignalTypeSchema,
  })
  .strict();

export const CompanyCultureInputSchema = z
  .object({
    companyName: z.string().trim().min(1).max(120),
    interviewerResponses: z.array(InterviewerResponseSchema).min(1).max(50),
  })
  .strict();

export const CreateCultureMatrixSchema = z
  .object({
    companies: z.array(CompanyCultureInputSchema).min(1).max(5),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const PatchCultureMatrixSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    status: z.enum(["ANALYZED", "ARCHIVED", "DEGRADED_FALLBACK"]).optional(),
    companies: z.array(CompanyCultureInputSchema).min(1).max(5).optional(),
  })
  .strict();

export type SignalType = z.infer<typeof SignalTypeSchema>;
export type CreateCultureMatrixInput = z.infer<typeof CreateCultureMatrixSchema>;
export type CompanyCultureInput = z.infer<typeof CompanyCultureInputSchema>;

export interface RankedCompanyCultureScore {
  readonly rank: number;
  readonly companyName: string;
  readonly responseCount: number;
  readonly greenCount: number;
  readonly yellowCount: number;
  readonly redCount: number;
  readonly cultureScorePct: number;
  readonly riskLevel: "LOW" | "MODERATE" | "HIGH";
}

export interface CultureSignalMatrixResult {
  readonly companyCount: number;
  readonly topCultureScorePct: number;
  readonly topCompanyName: string;
  readonly totalGreenFlags: number;
  readonly totalYellowFlags: number;
  readonly totalRedFlags: number;
  readonly rankedCompanies: readonly RankedCompanyCultureScore[];
  readonly matrixDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F76HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CultureSignalMatrixRow,
    { readonly companyCount: number; readonly topCultureScorePct: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function computeCultureSignalMatrix(
  companies: readonly CompanyCultureInput[],
  degraded: boolean,
): CultureSignalMatrixResult {
  let totalGreenFlags = 0;
  let totalYellowFlags = 0;
  let totalRedFlags = 0;

  const scored = companies.map((company) => {
    let greenCount = 0;
    let yellowCount = 0;
    let redCount = 0;

    for (const resp of company.interviewerResponses) {
      if (resp.signal === "GREEN") greenCount += 1;
      else if (resp.signal === "YELLOW") yellowCount += 1;
      else redCount += 1;
    }

    totalGreenFlags += greenCount;
    totalYellowFlags += yellowCount;
    totalRedFlags += redCount;

    const responseCount = company.interviewerResponses.length;
    const rawScore = ((greenCount * 100 + yellowCount * 50) / responseCount);
    const cultureScorePct = Math.round(rawScore * 100) / 100;

    const riskLevel: "LOW" | "MODERATE" | "HIGH" =
      redCount >= 2 || cultureScorePct < 40
        ? "HIGH"
        : redCount === 1 || cultureScorePct < 70
          ? "MODERATE"
          : "LOW";

    return {
      companyName: company.companyName,
      responseCount,
      greenCount,
      yellowCount,
      redCount,
      cultureScorePct,
      riskLevel,
    };
  });

  scored.sort((a, b) => {
    if (b.cultureScorePct !== a.cultureScorePct) return b.cultureScorePct - a.cultureScorePct;
    if (b.greenCount !== a.greenCount) return b.greenCount - a.greenCount;
    if (a.redCount !== b.redCount) return a.redCount - b.redCount;
    return a.companyName.localeCompare(b.companyName);
  });

  const rankedCompanies: RankedCompanyCultureScore[] = scored.map((entry, idx) => ({
    rank: idx + 1,
    ...entry,
  }));

  const top = rankedCompanies[0];
  const matrixDigestSha256 = sha256Hex(canonicalJson(rankedCompanies));

  return {
    companyCount: rankedCompanies.length,
    topCultureScorePct: top.cultureScorePct,
    topCompanyName: top.companyName,
    totalGreenFlags,
    totalYellowFlags,
    totalRedFlags,
    rankedCompanies,
    matrixDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F76HandlerDeps) {
  return deps?.repo ?? new PrismaCultureSignalMatrixRepository();
}

function getLedger(deps?: F76HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F76HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CultureSignalMatrixRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    companyCount: row.companyCount,
    topCultureScorePct: row.topCultureScorePct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF76List(
  request: Request,
  deps?: F76HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F76_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F76_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF76Create(
  request: Request,
  deps?: F76HandlerDeps,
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
          message: "Tenant rate limit exceeded for culture signal tracker",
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

  const parsed = CreateCultureMatrixSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid culture signal matrix payload (expected 1 to 5 companies with GREEN/YELLOW/RED signals)",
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
            message: "Deleted culture signal matrix cannot be resurrected",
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
      F76_EVENT_TYPE,
      F76_EVENT_SOURCE,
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

  const result = computeCultureSignalMatrix(parsed.data.companies, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "ANALYZED";
  const auditChecksum = computeChainedAuditChecksum(
    F76_GENESIS_CHECKSUM,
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
    companyCount: result.companyCount,
    topCultureScorePct: result.topCultureScorePct,
    payloadJson: {
      companies: parsed.data.companies,
    } as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F76_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F76_EVENT_TYPE,
    F76_EVENT_SOURCE,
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

export async function handleF76Get(
  request: Request,
  id: string,
  deps?: F76HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Culture signal matrix not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF76Patch(
  request: Request,
  id: string,
  deps?: F76HandlerDeps,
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

  const parsed = PatchCultureMatrixSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid culture signal matrix patch payload",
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
      { error: { code: "NOT_FOUND", message: "Culture signal matrix not found" } },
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
  const nextResult = parsed.data.companies
    ? computeCultureSignalMatrix(parsed.data.companies, existing.degradedFallbackUsed)
    : (existing.resultJson as unknown as CultureSignalMatrixResult);
  const nextPayloadJson = parsed.data.companies
    ? ({ companies: parsed.data.companies } as unknown as Prisma.InputJsonValue)
    : (existing.payloadJson as unknown as Prisma.InputJsonValue);
  const nextPayloadHash = parsed.data.companies
    ? computePayloadHash({ companies: parsed.data.companies })
    : existing.payloadHash;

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
    companyCount: nextResult.companyCount,
    topCultureScorePct: nextResult.topCultureScorePct,
    payloadJson: nextPayloadJson,
    resultJson: nextResult as unknown as Prisma.InputJsonValue,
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
    F76_EVENT_TYPE,
    F76_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF76Delete(
  request: Request,
  id: string,
  deps?: F76HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Culture signal matrix not found" } },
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

export async function handleF76Stream(
  request: Request,
  id: string,
  deps?: F76HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Culture signal matrix not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F76_EVENT_TYPE, F76_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
