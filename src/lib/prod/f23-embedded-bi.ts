import "server-only";

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import type { Prisma } from "@/generated/prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  authenticateAndAuthorize,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import { deriveKey } from "@/lib/keys";
import {
  buildCloudEvent,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  measureLatencyMs,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaReportScheduleRepository,
  type ReportScheduleRow,
} from "@/lib/prod/batch05-repositories";

export const F23_FEATURE_CODE = "R06-F23";
export const F23_CONTRACT_ID = "contracts.bi.embed.jwt.v1";
export const F23_EVENT_TYPE =
  "com.vitatalent.r06.r37_embedded_analytics_executive_dashboards.v1";
export const F23_EVENT_SOURCE = "/api/v2/prod/embedded-bi";
export const F23_MIN_TTL_SECONDS = 60;
export const F23_MAX_TTL_SECONDS = 900;
export const F23_P95_RENDER_SLA_MS = 250;
export const F23_DEGRADED_SLA_MS = 500;
const F23_GENESIS_CHECKSUM = "0".repeat(64);
const F23_JWT_ISSUER = "vitatalent.prod.embedded-bi";
const F23_EMBED_KEY_PURPOSE = "prod-bi-embed-jwt-hmac";

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const WidgetTypeSchema = z.enum(["kpi_card", "trend_line", "funnel", "cohort_table", "distribution"]);

const DashboardWidgetSchema = z.object({
  widgetId: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  widgetType: WidgetTypeSchema,
  metricKey: z.string().trim().min(1).max(80),
  values: z.array(z.number().finite()).min(1).max(200),
  targetValue: z.number().finite().optional(),
});

export const CreateEmbeddedBiSchema = z.object({
  dashboardId: z.string().trim().min(1).max(120),
  tokenTtlSeconds: z
    .number()
    .int()
    .min(F23_MIN_TTL_SECONDS)
    .max(F23_MAX_TTL_SECONDS)
    .default(300),
  scope: z.string().trim().min(1).max(120).default("bi:embed:read"),
  audience: z.string().trim().min(1).max(120).default("executive-portal"),
  widgets: z.array(DashboardWidgetSchema).min(1).max(25),
  scheduleCron: z.string().trim().min(5).max(64).optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchEmbeddedBiSchema = z.object({
  expectedVersion: z.number().int().min(1),
  dashboardId: z.string().trim().min(1).max(120).optional(),
  tokenTtlSeconds: z
    .number()
    .int()
    .min(F23_MIN_TTL_SECONDS)
    .max(F23_MAX_TTL_SECONDS)
    .optional(),
  scope: z.string().trim().min(1).max(120).optional(),
  status: z.enum(["ACTIVE", "DEGRADED_ACTIVE", "REVOKED", "REVIEWED"]).optional(),
});

export type CreateEmbeddedBiInput = z.infer<typeof CreateEmbeddedBiSchema>;

export interface EmbedJwtClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly tenantId: string;
  readonly dashboardId: string;
  readonly scope: string;
  readonly contract: typeof F23_CONTRACT_ID;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
}

export interface MintEmbedJwtInput {
  readonly tenantId: string;
  readonly actorId: string;
  readonly dashboardId: string;
  readonly ttlSeconds: number;
  readonly scope?: string;
  readonly audience?: string;
  readonly nowSec?: number;
  readonly hmacKey?: Uint8Array;
}

export interface MintEmbedJwtResult {
  readonly token: string;
  readonly claims: EmbedJwtClaims;
  readonly expiresAt: string;
}

export interface VerifyEmbedJwtResult {
  readonly valid: boolean;
  readonly claims?: EmbedJwtClaims;
  readonly reason?:
    | "MALFORMED_TOKEN"
    | "INVALID_HEADER"
    | "INVALID_SIGNATURE"
    | "INVALID_PAYLOAD"
    | "CONTRACT_MISMATCH"
    | "TOKEN_EXPIRED"
    | "TOKEN_NOT_YET_VALID"
    | "TTL_OUT_OF_BOUNDS"
    | "TENANT_MISMATCH"
    | "DASHBOARD_MISMATCH";
}

export interface AggregatedWidget {
  readonly widgetId: string;
  readonly title: string;
  readonly widgetType: z.infer<typeof WidgetTypeSchema>;
  readonly metricKey: string;
  readonly sampleCount: number;
  readonly sum: number;
  readonly mean: number;
  readonly min: number;
  readonly max: number;
  readonly p95: number;
  readonly targetValue: number | null;
  readonly attainmentPct: number | null;
}

export interface EmbeddedBiEvaluation {
  readonly contractId: typeof F23_CONTRACT_ID;
  readonly dashboardId: string;
  readonly tokenTtlSeconds: number;
  readonly embedJwt: string;
  readonly embedJwtExpiresAt: string;
  readonly embedJwtJti: string;
  readonly widgetCount: number;
  readonly widgets: readonly AggregatedWidget[];
  readonly kpiSummary: {
    readonly totalSamples: number;
    readonly averageMean: number;
    readonly averageAttainmentPct: number | null;
  };
  readonly p95RenderMs: number;
  readonly renderSlaTargetMs: number;
  readonly slaCompliant: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F23HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ReportScheduleRow,
    { readonly dashboardId: string; readonly tokenTtlSeconds: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly embedJwtKey?: Uint8Array;
  readonly nowSec?: () => number;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function fromBase64Url(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

function getEmbedSigningKey(override?: Uint8Array): Uint8Array {
  return override ?? deriveKey(F23_EMBED_KEY_PURPOSE);
}

/**
 * Mints a short-lived HS256 JWT bound to tenantId + dashboardId using an
 * HKDF-isolated signing key (`deriveKey("prod-bi-embed-jwt-hmac")`).
 * Enforces strict TTL bounds between 60 and 900 seconds.
 */
export function mintEmbedJwt(input: MintEmbedJwtInput): MintEmbedJwtResult {
  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds < F23_MIN_TTL_SECONDS ||
    input.ttlSeconds > F23_MAX_TTL_SECONDS
  ) {
    throw new RangeError(
      `Embed JWT ttlSeconds must be an integer between ${F23_MIN_TTL_SECONDS} and ${F23_MAX_TTL_SECONDS}`,
    );
  }

  const iat = input.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = iat + input.ttlSeconds;
  const claims: EmbedJwtClaims = {
    iss: F23_JWT_ISSUER,
    aud: input.audience ?? "executive-portal",
    sub: input.actorId,
    tenantId: input.tenantId,
    dashboardId: input.dashboardId,
    scope: input.scope ?? "bi:embed:read",
    contract: F23_CONTRACT_ID,
    iat,
    exp,
    jti: randomUUID(),
  };

  const headerSegment = toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadSegment = toBase64Url(JSON.stringify(claims));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const key = getEmbedSigningKey(input.hmacKey);
  const signature = createHmac("sha256", key).update(signingInput, "utf8").digest();
  const token = `${signingInput}.${toBase64Url(signature)}`;

  return {
    token,
    claims,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

function isEmbedJwtClaims(value: unknown): value is EmbedJwtClaims {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.iss === "string" &&
    typeof c.aud === "string" &&
    typeof c.sub === "string" &&
    typeof c.tenantId === "string" &&
    typeof c.dashboardId === "string" &&
    typeof c.scope === "string" &&
    typeof c.contract === "string" &&
    typeof c.iat === "number" &&
    Number.isFinite(c.iat) &&
    typeof c.exp === "number" &&
    Number.isFinite(c.exp) &&
    typeof c.jti === "string"
  );
}

/**
 * Verifies an HS256 embed JWT with constant-time signature comparison,
 * expiry/TTL bounds validation, contract check, and tenant/dashboard binding.
 */
export function verifyEmbedJwt(
  token: string,
  options?: {
    readonly expectedTenantId?: string;
    readonly expectedDashboardId?: string;
    readonly nowSec?: number;
    readonly hmacKey?: Uint8Array;
  },
): VerifyEmbedJwtResult {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { valid: false, reason: "MALFORMED_TOKEN" };
  }

  const [headerSegment, payloadSegment, signatureSegment] = parts;
  let header: unknown;
  try {
    header = JSON.parse(fromBase64Url(headerSegment));
  } catch {
    return { valid: false, reason: "INVALID_HEADER" };
  }
  if (
    !header ||
    typeof header !== "object" ||
    (header as Record<string, unknown>).alg !== "HS256" ||
    (header as Record<string, unknown>).typ !== "JWT"
  ) {
    return { valid: false, reason: "INVALID_HEADER" };
  }

  const key = getEmbedSigningKey(options?.hmacKey);
  const expectedSig = createHmac("sha256", key)
    .update(`${headerSegment}.${payloadSegment}`, "utf8")
    .digest();
  const expectedB64 = expectedSig.toString("base64url");
  const actualBuf = Buffer.from(signatureSegment, "utf8");
  const expectedBuf = Buffer.from(expectedB64, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: "INVALID_SIGNATURE" };
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(fromBase64Url(payloadSegment));
  } catch {
    return { valid: false, reason: "INVALID_PAYLOAD" };
  }
  if (!isEmbedJwtClaims(parsedPayload)) {
    return { valid: false, reason: "INVALID_PAYLOAD" };
  }
  if (parsedPayload.contract !== F23_CONTRACT_ID) {
    return { valid: false, reason: "CONTRACT_MISMATCH" };
  }

  const ttl = parsedPayload.exp - parsedPayload.iat;
  if (ttl < F23_MIN_TTL_SECONDS || ttl > F23_MAX_TTL_SECONDS) {
    return { valid: false, reason: "TTL_OUT_OF_BOUNDS" };
  }

  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  if (parsedPayload.iat > nowSec) {
    return { valid: false, reason: "TOKEN_NOT_YET_VALID" };
  }
  if (parsedPayload.exp <= nowSec) {
    return { valid: false, reason: "TOKEN_EXPIRED" };
  }
  if (
    options?.expectedTenantId !== undefined &&
    parsedPayload.tenantId !== options.expectedTenantId
  ) {
    return { valid: false, reason: "TENANT_MISMATCH" };
  }
  if (
    options?.expectedDashboardId !== undefined &&
    parsedPayload.dashboardId !== options.expectedDashboardId
  ) {
    return { valid: false, reason: "DASHBOARD_MISMATCH" };
  }

  return { valid: true, claims: parsedPayload };
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function computeP95(sortedValues: readonly number[]): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(sortedValues.length * 0.95) - 1),
  );
  return round2(sortedValues[idx]);
}

export function evaluateEmbeddedBiDashboard(
  input: CreateEmbeddedBiInput,
  tenantId: string,
  actorId: string,
  degraded: boolean,
  options?: { readonly nowSec?: number; readonly embedJwtKey?: Uint8Array },
): EmbeddedBiEvaluation {
  const startedAt = performance.now();
  const minted = mintEmbedJwt({
    tenantId,
    actorId,
    dashboardId: input.dashboardId,
    ttlSeconds: input.tokenTtlSeconds,
    scope: input.scope,
    audience: input.audience,
    nowSec: options?.nowSec,
    hmacKey: options?.embedJwtKey,
  });

  // In degraded mode, serve bounded summary widgets while preserving < 500ms SLA.
  const activeWidgets = degraded ? input.widgets.slice(0, 3) : input.widgets;
  const widgets: AggregatedWidget[] = activeWidgets.map((widget) => {
    const sorted = [...widget.values].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, n) => acc + n, 0);
    const mean = sum / sorted.length;
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    const p95 = computeP95(sorted);
    const targetValue = widget.targetValue ?? null;
    const attainmentPct =
      targetValue !== null && targetValue !== 0 ? round2((mean / targetValue) * 100) : null;

    return {
      widgetId: widget.widgetId,
      title: widget.title,
      widgetType: widget.widgetType,
      metricKey: widget.metricKey,
      sampleCount: sorted.length,
      sum: round2(sum),
      mean: round2(mean),
      min: round2(min),
      max: round2(max),
      p95,
      targetValue,
      attainmentPct,
    };
  });

  const totalSamples = widgets.reduce((acc, w) => acc + w.sampleCount, 0);
  const averageMean =
    widgets.length > 0 ? round2(widgets.reduce((acc, w) => acc + w.mean, 0) / widgets.length) : 0;
  const attainmentValues = widgets
    .map((w) => w.attainmentPct)
    .filter((v): v is number => v !== null);
  const averageAttainmentPct =
    attainmentValues.length > 0
      ? round2(attainmentValues.reduce((acc, v) => acc + v, 0) / attainmentValues.length)
      : null;

  const p95RenderMs = measureLatencyMs(startedAt);
  const renderSlaTargetMs = degraded ? F23_DEGRADED_SLA_MS : F23_P95_RENDER_SLA_MS;

  return {
    contractId: F23_CONTRACT_ID,
    dashboardId: input.dashboardId,
    tokenTtlSeconds: input.tokenTtlSeconds,
    embedJwt: minted.token,
    embedJwtExpiresAt: minted.expiresAt,
    embedJwtJti: minted.claims.jti,
    widgetCount: widgets.length,
    widgets,
    kpiSummary: {
      totalSamples,
      averageMean,
      averageAttainmentPct,
    },
    p95RenderMs,
    renderSlaTargetMs,
    slaCompliant: p95RenderMs < renderSlaTargetMs,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F23HandlerDeps) {
  return deps?.repo ?? new PrismaReportScheduleRepository();
}

function getLedger(deps?: F23HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F23HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ReportScheduleRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    dashboardId: row.dashboardId,
    tokenTtlSeconds: row.tokenTtlSeconds,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF23List(
  request: Request,
  deps?: F23HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F23_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F23_FEATURE_CODE,
      contractId: F23_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF23Create(
  request: Request,
  deps?: F23HandlerDeps,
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
          message: "Tenant rate limit exceeded for embedded BI dashboards",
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

  const parsed = CreateEmbeddedBiSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid embedded BI dashboard payload",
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
    // Check soft-delete tombstone BEFORE payloadHash conflict so deleted rows can never be resurrected.
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted embedded BI dashboard cannot be resurrected",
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
      F23_EVENT_TYPE,
      F23_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: measureLatencyMs(startMs),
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

  const result = evaluateEmbeddedBiDashboard(
    parsed.data,
    auth.principal.tenantId,
    auth.principal.actorId,
    degraded,
    { nowSec: deps?.nowSec?.(), embedJwtKey: deps?.embedJwtKey },
  );
  const status = degraded ? "DEGRADED_ACTIVE" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F23_GENESIS_CHECKSUM,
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
    dashboardId: parsed.data.dashboardId,
    tokenTtlSeconds: parsed.data.tokenTtlSeconds,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F23_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, parsed.data.widgets.length),
  });

  const event = buildCloudEvent(F23_EVENT_TYPE, F23_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF23Get(
  request: Request,
  id: string,
  deps?: F23HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Embedded BI dashboard not found" } },
      404,
    );
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF23Patch(
  request: Request,
  id: string,
  deps?: F23HandlerDeps,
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

  const parsed = PatchEmbeddedBiSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid embedded BI dashboard patch payload",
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
      { error: { code: "NOT_FOUND", message: "Embedded BI dashboard not found" } },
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
  const nextDashboardId = parsed.data.dashboardId ?? existing.dashboardId;
  const nextTtl = parsed.data.tokenTtlSeconds ?? existing.tokenTtlSeconds;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    dashboardId: nextDashboardId,
    tokenTtlSeconds: nextTtl,
    ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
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
    dashboardId: nextDashboardId,
    tokenTtlSeconds: nextTtl,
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

  const event = buildCloudEvent(F23_EVENT_TYPE, F23_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore({ ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF23Delete(
  request: Request,
  id: string,
  deps?: F23HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Embedded BI dashboard not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF23Stream(
  request: Request,
  id: string,
  deps?: F23HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Embedded BI dashboard not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F23_EVENT_TYPE, F23_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
