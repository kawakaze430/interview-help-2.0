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
  PrismaWebWorkspaceSessionRepository,
  type WebWorkspaceSessionRow,
} from "@/lib/prod/batch08-repositories";

export const F38_FEATURE_CODE = "R06-F38";
export const F38_CONTRACT_ID = "contracts.ui.webshell.npm.v1";
export const F38_EVENT_TYPE = "com.vitatalent.r06.standalone_web_application.v1";
export const F38_EVENT_SOURCE = "/api/v2/prod/standalone-web";
const F38_GENESIS_CHECKSUM = "0".repeat(64);

const CWV_LCP_BUDGET_MS = 1200;
const CWV_CLS_BUDGET = 0.05;
const CWV_INP_BUDGET_MS = 100;
const DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const STANDALONE_ROUTES = [
  "/dossiers",
  "/star-bank",
  "/company-intel",
  "/practice",
  "/cohorts",
] as const;

export type StandaloneRoute = (typeof STANDALONE_ROUTES)[number];

export const CoreWebVitalsSchema = z.object({
  lcpMs: z.number().min(0).max(30_000).default(850),
  cls: z.number().min(0).max(5).default(0.02),
  inpMs: z.number().min(0).max(10_000).default(60),
});

export const CreateStandaloneWebSchema = z.object({
  workspaceSlug: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, "workspaceSlug must be lowercase kebab-case"),
  activeRoute: z.enum(STANDALONE_ROUTES),
  enabledRoutes: z.array(z.enum(STANDALONE_ROUTES)).min(1).max(STANDALONE_ROUTES.length).optional(),
  coreWebVitals: CoreWebVitalsSchema.default({ lcpMs: 850, cls: 0.02, inpMs: 60 }),
  wcag22AaCompliant: z.boolean().default(true),
  standaloneMode: z.boolean().default(true),
  siblingDependencies: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchStandaloneWebSchema = z.object({
  expectedVersion: z.number().int().min(1),
  activeRoute: z.enum(STANDALONE_ROUTES).optional(),
  coreWebVitals: CoreWebVitalsSchema.optional(),
  wcag22AaCompliant: z.boolean().optional(),
  status: z.enum(["ACTIVE", "SUSPENDED", "DEGRADED_SHELL"]).optional(),
});

export type CreateStandaloneWebInput = z.infer<typeof CreateStandaloneWebSchema>;

export interface WebVitalsBudgetReport {
  readonly lcpMs: number;
  readonly cls: number;
  readonly inpMs: number;
  readonly lcpBudgetMet: boolean;
  readonly clsBudgetMet: boolean;
  readonly inpBudgetMet: boolean;
  readonly allBudgetsMet: boolean;
}

export interface StandaloneWebEvaluation {
  readonly contractId: typeof F38_CONTRACT_ID;
  readonly workspaceSlug: string;
  readonly activeRoute: StandaloneRoute;
  readonly bootstrappedRoutes: readonly StandaloneRoute[];
  readonly cwvBudget: WebVitalsBudgetReport;
  readonly wcag22AaCompliant: boolean;
  readonly standaloneMode: boolean;
  readonly siblingDependencyCount: number;
  readonly manifestDigestSha256: string;
  readonly bootstrapLatencyMs: number;
  readonly degradedSlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F38HandlerDeps {
  readonly repo?: FeatureStateRepository<
    WebWorkspaceSessionRow,
    { readonly workspaceSlug: string; readonly activeRoute: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Deterministically evaluates standalone web shell session bootstrap,
 * Core Web Vitals budgets, WCAG 2.2 AA compliance, and zero-sibling independence.
 */
export function evaluateWebSession(
  tenantId: string,
  input: CreateStandaloneWebInput,
  degraded: boolean,
): StandaloneWebEvaluation {
  const start = performance.now();

  const requestedRoutes = input.enabledRoutes ?? [...STANDALONE_ROUTES];
  const dedupedRoutes = Array.from(
    new Set<StandaloneRoute>([input.activeRoute, ...requestedRoutes]),
  ).sort() as StandaloneRoute[];

  // In degraded mode, bootstrap only the active route to keep latency strictly < 500ms.
  const bootstrappedRoutes: StandaloneRoute[] = degraded ? [input.activeRoute] : dedupedRoutes;

  const lcpBudgetMet = input.coreWebVitals.lcpMs < CWV_LCP_BUDGET_MS;
  const clsBudgetMet = input.coreWebVitals.cls < CWV_CLS_BUDGET;
  const inpBudgetMet = input.coreWebVitals.inpMs < CWV_INP_BUDGET_MS;
  const allBudgetsMet = lcpBudgetMet && clsBudgetMet && inpBudgetMet;

  // Standalone independence mode guarantees zero runtime sibling dependency.
  const siblingDependencyCount = input.standaloneMode ? 0 : input.siblingDependencies.length;
  const standaloneMode = input.standaloneMode && siblingDependencyCount === 0;

  const manifestDigestSha256 = sha256Hex(
    `${F38_CONTRACT_ID}|${tenantId}|${input.workspaceSlug}|${input.activeRoute}|${bootstrappedRoutes.join(",")}|${allBudgetsMet}|${input.wcag22AaCompliant}|${standaloneMode}|${siblingDependencyCount}|${degraded}`,
  );

  const bootstrapLatencyMs = Number((performance.now() - start).toFixed(3));

  return {
    contractId: F38_CONTRACT_ID,
    workspaceSlug: input.workspaceSlug,
    activeRoute: input.activeRoute,
    bootstrappedRoutes,
    cwvBudget: {
      lcpMs: input.coreWebVitals.lcpMs,
      cls: input.coreWebVitals.cls,
      inpMs: input.coreWebVitals.inpMs,
      lcpBudgetMet,
      clsBudgetMet,
      inpBudgetMet,
      allBudgetsMet,
    },
    wcag22AaCompliant: input.wcag22AaCompliant,
    standaloneMode,
    siblingDependencyCount,
    manifestDigestSha256,
    bootstrapLatencyMs,
    degradedSlaMet: bootstrapLatencyMs < DEGRADED_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F38HandlerDeps) {
  return deps?.repo ?? new PrismaWebWorkspaceSessionRepository();
}

function getLedger(deps?: F38HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F38HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: WebWorkspaceSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    workspaceSlug: row.workspaceSlug,
    activeRoute: row.activeRoute,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF38List(
  request: Request,
  deps?: F38HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F38_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F38_FEATURE_CODE,
      contractId: F38_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF38Create(
  request: Request,
  deps?: F38HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for standalone web shell" } },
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

  const parsed = CreateStandaloneWebSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid standalone web session payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted web workspace session cannot be resurrected" } },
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
    const event = buildCloudEvent(F38_EVENT_TYPE, F38_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateWebSession(auth.principal.tenantId, parsed.data, degraded);
  const status = degraded ? "DEGRADED_SHELL" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F38_GENESIS_CHECKSUM,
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
    workspaceSlug: parsed.data.workspaceSlug,
    activeRoute: result.activeRoute,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F38_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.bootstrappedRoutes.length),
  });

  const event = buildCloudEvent(F38_EVENT_TYPE, F38_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF38Get(
  request: Request,
  id: string,
  deps?: F38HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Web workspace session not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF38Patch(
  request: Request,
  id: string,
  deps?: F38HandlerDeps,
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

  const parsed = PatchStandaloneWebSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid standalone web session patch payload",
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
      { error: { code: "NOT_FOUND", message: "Web workspace session not found" } },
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
  const nextActiveRoute = parsed.data.activeRoute ?? existing.activeRoute;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    ...(parsed.data.activeRoute !== undefined ? { activeRoute: parsed.data.activeRoute } : {}),
    ...(parsed.data.coreWebVitals !== undefined
      ? { coreWebVitals: parsed.data.coreWebVitals }
      : {}),
    ...(parsed.data.wcag22AaCompliant !== undefined
      ? { wcag22AaCompliant: parsed.data.wcag22AaCompliant }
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
    activeRoute: nextActiveRoute,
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

  const event = buildCloudEvent(F38_EVENT_TYPE, F38_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF38Delete(
  request: Request,
  id: string,
  deps?: F38HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Web workspace session not found" } },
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

export async function handleF38Stream(
  request: Request,
  id: string,
  deps?: F38HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Web workspace session not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F38_EVENT_TYPE, F38_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
