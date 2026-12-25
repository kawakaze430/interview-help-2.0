import "server-only";

import { createHash } from "node:crypto";
import { isIP } from "node:net";

import type { NextRequest } from "next/server";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { authenticateAndAuthorize, type ProdAuthDeps } from "@/lib/auth/prod-guard";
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
  PrismaUsageLedgerRepository,
  type FeatureStateRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaFunnelAnalyticsRepository,
  type FunnelAnalyticsRow,
} from "@/lib/prod/batch02-repositories";

export const F07_EVENT_TYPE = "com.vitatalent.r06.application_funnel_analytics.v1";
export const F07_FEATURE_CODE = "R06-F07";
const F07_SOURCE = "/api/v2/interview_help_2_0/application-funnel-analytics";

export const FUNNEL_STAGES = [
  "APPLIED",
  "SCREEN",
  "TECHNICAL",
  "ONSITE",
  "OFFER",
  "ACCEPTED",
] as const;

export type FunnelStage = (typeof FUNNEL_STAGES)[number];

const STAGE_ORDER = new Map<FunnelStage, number>(
  FUNNEL_STAGES.map((stage, index) => [stage, index]),
);

const StageMetricInputSchema = z
  .object({
    stage: z.enum(FUNNEL_STAGES),
    enteredCount: z.number().int().min(0).max(1_000_000),
    completedCount: z.number().int().min(0).max(1_000_000),
    durationsHours: z.array(z.number().min(0).max(8_760)).max(500).default([]),
  })
  .refine((val) => val.completedCount <= val.enteredCount, {
    message: "completedCount cannot exceed enteredCount.",
    path: ["completedCount"],
  });

const WebhookTriggerInputSchema = z
  .object({
    triggerId: z.string().min(1).max(80),
    targetUrl: z.string().min(8).max(512),
    eventFilter: z
      .enum(["BOTTLENECK_ALERT", "CONVERSION_DROP", "DAILY_DIGEST", "STAGE_SLA_BREACH"])
      .default("BOTTLENECK_ALERT"),
    cronExpression: z.string().min(5).max(80).default("0 9 * * 1-5"),
    maxRetries: z.number().int().min(1).max(8).default(4),
    baseDelayMs: z.number().int().min(100).max(60_000).default(1_000),
    maxDelayMs: z.number().int().min(1_000).max(600_000).default(60_000),
    dedupKey: z.string().min(1).max(120).optional(),
  })
  .refine((val) => val.maxDelayMs >= val.baseDelayMs, {
    message: "maxDelayMs must be greater than or equal to baseDelayMs.",
    path: ["maxDelayMs"],
  });

export const CreateFunnelAnalyticsSchema = z
  .object({
    cohortName: z.string().min(2).max(160),
    windowDays: z.number().int().min(1).max(365).default(30),
    stageMetrics: z.array(StageMetricInputSchema).min(2).max(6),
    webhookTriggers: z.array(WebhookTriggerInputSchema).max(20).default([]),
    slaThresholdHours: z.number().min(1).max(720).default(72),
  })
  .refine(
    (val) => {
      const seen = new Set(val.stageMetrics.map((m) => m.stage));
      return seen.size === val.stageMetrics.length;
    },
    {
      message: "stageMetrics must not contain duplicate stages.",
      path: ["stageMetrics"],
    },
  );

export const UpdateFunnelAnalyticsSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    cohortName: z.string().min(2).max(160).optional(),
    windowDays: z.number().int().min(1).max(365).optional(),
    stageMetrics: z.array(StageMetricInputSchema).min(2).max(6).optional(),
    webhookTriggers: z.array(WebhookTriggerInputSchema).max(20).optional(),
    slaThresholdHours: z.number().min(1).max(720).optional(),
  })
  .refine(
    (val) => {
      if (!val.stageMetrics) return true;
      const seen = new Set(val.stageMetrics.map((m) => m.stage));
      return seen.size === val.stageMetrics.length;
    },
    {
      message: "stageMetrics must not contain duplicate stages.",
      path: ["stageMetrics"],
    },
  );

export type CreateFunnelAnalyticsInput = z.infer<typeof CreateFunnelAnalyticsSchema>;
export type UpdateFunnelAnalyticsInput = z.infer<typeof UpdateFunnelAnalyticsSchema>;

export interface StageAnalysis {
  readonly stage: FunnelStage;
  readonly enteredCount: number;
  readonly completedCount: number;
  readonly droppedCount: number;
  readonly stagePassRateBps: number;
  readonly medianTimeInStageHours: number;
  readonly slaBreached: boolean;
}

export interface StageTransition {
  readonly fromStage: FunnelStage;
  readonly toStage: FunnelStage;
  readonly conversionRateBps: number;
  readonly dropOffCount: number;
  readonly dropOffRateBps: number;
}

export interface BottleneckDiagnostic {
  readonly fromStage: FunnelStage;
  readonly toStage: FunnelStage;
  readonly conversionRateBps: number;
  readonly dropOffRateBps: number;
  readonly dropOffCount: number;
  readonly slaBreachedStages: readonly FunnelStage[];
  readonly recommendation: string;
}

export interface BackoffAttempt {
  readonly attempt: number;
  readonly delayMs: number;
  readonly cumulativeDelayMs: number;
}

export interface ScheduledWebhookDelivery {
  readonly triggerId: string;
  readonly dedupKey: string;
  readonly targetHost: string;
  readonly targetUrl: string;
  readonly eventFilter: string;
  readonly cronExpression: string;
  readonly deliveryState: "SCHEDULED" | "CIRCUIT_OPEN_DEFERRED" | "DEGRADED_QUEUED";
  readonly backoffSchedule: readonly BackoffAttempt[];
}

export interface FunnelAnalyticsResult {
  readonly cohortName: string;
  readonly windowDays: number;
  readonly overallConversionRateBps: number;
  readonly stages: readonly StageAnalysis[];
  readonly transitions: readonly StageTransition[];
  readonly bottleneck: BottleneckDiagnostic | null;
  readonly scheduledDeliveries: readonly ScheduledWebhookDelivery[];
  readonly deduplicatedTriggersSkipped: number;
  readonly degradedFallbackUsed: boolean;
  readonly latencyMs: number;
}

export type FunnelAnalyticsRepo = FeatureStateRepository<
  FunnelAnalyticsRow,
  { readonly conversionRateBps: number; readonly scheduledTriggers: number }
>;

/**
 * Per-tenant, per-downstream-host sliding-window circuit breaker.
 * Isolates failing webhook destinations so one unhealthy target never impacts
 * other downstream targets or other tenants.
 */
export class DownstreamCircuitBreakerRegistry {
  private readonly failures = new Map<string, number[]>();
  private readonly openUntil = new Map<string, number>();

  constructor(
    private readonly maxFailures = 3,
    private readonly windowMs = 60_000,
    private readonly openDurationMs = 30_000,
  ) {}

  private key(tenantId: string, targetHost: string): string {
    return `${tenantId}::${targetHost.toLowerCase()}`;
  }

  isOpen(tenantId: string, targetHost: string, nowMs = Date.now()): boolean {
    const until = this.openUntil.get(this.key(tenantId, targetHost));
    return until !== undefined && nowMs < until;
  }

  recordFailure(tenantId: string, targetHost: string, nowMs = Date.now()): void {
    const k = this.key(tenantId, targetHost);
    const recent = (this.failures.get(k) ?? []).filter((ts) => nowMs - ts <= this.windowMs);
    recent.push(nowMs);
    this.failures.set(k, recent);
    if (recent.length >= this.maxFailures) {
      this.openUntil.set(k, nowMs + this.openDurationMs);
    }
  }

  recordSuccess(tenantId: string, targetHost: string): void {
    const k = this.key(tenantId, targetHost);
    this.failures.delete(k);
    this.openUntil.delete(k);
  }

  resetTarget(tenantId: string, targetHost: string): void {
    this.recordSuccess(tenantId, targetHost);
  }
}

export interface F07HandlerDeps {
  readonly repo?: FunnelAnalyticsRepo;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly resilience?: TenantResilienceController;
  readonly downstreamBreakers?: DownstreamCircuitBreakerRegistry;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController();
const defaultDownstreamBreakers = new DownstreamCircuitBreakerRegistry();

function getDeps(overrides?: F07HandlerDeps) {
  return {
    repo: overrides?.repo ?? new PrismaFunnelAnalyticsRepository(),
    usageLedger: overrides?.usageLedger ?? new PrismaUsageLedgerRepository(),
    authDeps: overrides?.authDeps,
    resilience: overrides?.resilience ?? defaultResilience,
    downstreamBreakers: overrides?.downstreamBreakers ?? defaultDownstreamBreakers,
    hmacKey: overrides?.hmacKey,
  };
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();
  if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:1" || ip === "0:0:0:0:0:0:0:0") {
    return true;
  }
  // IPv4-mapped IPv6 (dotted or hex form, e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith("::ffff:")) {
    const suffix = ip.slice("::ffff:".length);
    if (isIP(suffix) === 4) {
      return isBlockedIpv4(suffix);
    }
    const hexParts = suffix.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isBlockedIpv4(ipv4);
      }
    }
    return true;
  }
  const firstSegment = ip.split(":")[0] ?? "";
  if (
    firstSegment.startsWith("fc") ||
    firstSegment.startsWith("fd") || // fc00::/7 unique local
    firstSegment.startsWith("fe8") ||
    firstSegment.startsWith("fe9") ||
    firstSegment.startsWith("fea") ||
    firstSegment.startsWith("feb") || // fe80::/10 link-local
    firstSegment.startsWith("ff") // ff00::/8 multicast
  ) {
    return true;
  }
  return false;
}

export function validateWebhookUrl(
  rawUrl: string,
): { ok: true; normalizedUrl: string; targetHost: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Webhook targetUrl must be a valid absolute URL." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Webhook targetUrl must use HTTPS." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Webhook targetUrl must not embed credentials." };
  }

  const rawHost = parsed.hostname.toLowerCase();
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost.replace(/\.$/, "");

  if (!host) {
    return { ok: false, reason: "Webhook targetUrl must include a hostname." };
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, reason: `Webhook target host "${host}" is blocked by SSRF policy.` };
  }

  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    if (isBlockedIpv4(host)) {
      return { ok: false, reason: `Webhook IPv4 target "${host}" is blocked by SSRF policy.` };
    }
  } else if (ipVersion === 6) {
    if (isBlockedIpv6(host)) {
      return { ok: false, reason: `Webhook IPv6 target "${host}" is blocked by SSRF policy.` };
    }
  } else if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, reason: "Numeric-encoded IP hostnames are blocked by SSRF policy." };
  }

  return { ok: true, normalizedUrl: parsed.toString(), targetHost: host };
}

/**
 * Computes a deterministic exponential backoff schedule with AWS-style
 * decorrelated jitter seeded via SHA-256 (zero Math.random).
 */
export function computeBackoffSchedule(
  seed: string,
  maxRetries: number,
  baseDelayMs: number,
  maxDelayMs: number,
): readonly BackoffAttempt[] {
  const attempts: BackoffAttempt[] = [];
  let prevDelay = baseDelayMs;
  let cumulativeDelayMs = 0;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const digest = createHash("sha256").update(`${seed}|attempt:${attempt}`, "utf8").digest();
    const uint32 = digest.readUInt32BE(0);
    const unit = uint32 / 0x1_0000_0000;
    const upperBound = Math.max(baseDelayMs, prevDelay * 3);
    const jittered = baseDelayMs + Math.floor(unit * (upperBound - baseDelayMs + 1));
    const delayMs = Math.min(maxDelayMs, Math.max(baseDelayMs, jittered));
    cumulativeDelayMs += delayMs;
    attempts.push({ attempt, delayMs, cumulativeDelayMs });
    prevDelay = delayMs;
  }

  return attempts;
}

export function computeMedianHours(durations: readonly number[]): number {
  if (durations.length === 0) return 0;
  const sorted = [...durations].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(median * 100) / 100;
}

export function runFunnelAnalyticsEngine(
  tenantId: string,
  input: CreateFunnelAnalyticsInput,
  degraded: boolean,
  downstreamBreakers: DownstreamCircuitBreakerRegistry,
): { ok: true; result: FunnelAnalyticsResult } | { ok: false; invalidUrl: string; reason: string } {
  const start = performance.now();

  const sortedMetrics = [...input.stageMetrics].sort(
    (a, b) => (STAGE_ORDER.get(a.stage) ?? 0) - (STAGE_ORDER.get(b.stage) ?? 0),
  );

  const stages: StageAnalysis[] = sortedMetrics.map((metric) => {
    const droppedCount = Math.max(0, metric.enteredCount - metric.completedCount);
    const stagePassRateBps =
      metric.enteredCount > 0
        ? Math.min(10_000, Math.round((metric.completedCount / metric.enteredCount) * 10_000))
        : 0;
    const medianTimeInStageHours = computeMedianHours(metric.durationsHours);
    return {
      stage: metric.stage,
      enteredCount: metric.enteredCount,
      completedCount: metric.completedCount,
      droppedCount,
      stagePassRateBps,
      medianTimeInStageHours,
      slaBreached: medianTimeInStageHours > input.slaThresholdHours,
    };
  });

  const transitions: StageTransition[] = [];
  for (let i = 0; i < stages.length - 1; i += 1) {
    const prev = stages[i];
    const next = stages[i + 1];
    const conversionRateBps =
      prev.enteredCount > 0
        ? Math.min(10_000, Math.round((next.enteredCount / prev.enteredCount) * 10_000))
        : 0;
    const dropOffCount = Math.max(0, prev.enteredCount - next.enteredCount);
    transitions.push({
      fromStage: prev.stage,
      toStage: next.stage,
      conversionRateBps,
      dropOffCount,
      dropOffRateBps: 10_000 - conversionRateBps,
    });
  }

  const firstStage = stages[0];
  const lastStage = stages[stages.length - 1];
  const overallConversionRateBps =
    firstStage && lastStage && firstStage.enteredCount > 0
      ? Math.min(10_000, Math.round((lastStage.completedCount / firstStage.enteredCount) * 10_000))
      : 0;

  let bottleneck: BottleneckDiagnostic | null = null;
  if (transitions.length > 0) {
    const worst = transitions.reduce((acc, current) =>
      current.dropOffRateBps > acc.dropOffRateBps ? current : acc,
    );
    const slaBreachedStages = stages.filter((s) => s.slaBreached).map((s) => s.stage);
    const recommendation =
      slaBreachedStages.length > 0
        ? `Prioritize ${worst.fromStage} -> ${worst.toStage} conversion (${worst.dropOffRateBps} bps drop-off) and reduce SLA latency in ${slaBreachedStages.join(", ")}.`
        : `Prioritize ${worst.fromStage} -> ${worst.toStage} conversion (${worst.dropOffRateBps} bps drop-off, ${worst.dropOffCount} candidates lost).`;
    bottleneck = {
      fromStage: worst.fromStage,
      toStage: worst.toStage,
      conversionRateBps: worst.conversionRateBps,
      dropOffRateBps: worst.dropOffRateBps,
      dropOffCount: worst.dropOffCount,
      slaBreachedStages,
      recommendation,
    };
  }

  const seenDedupKeys = new Set<string>();
  const scheduledDeliveries: ScheduledWebhookDelivery[] = [];
  let deduplicatedTriggersSkipped = 0;

  for (const trigger of input.webhookTriggers) {
    const validated = validateWebhookUrl(trigger.targetUrl);
    if (!validated.ok) {
      return { ok: false, invalidUrl: trigger.targetUrl, reason: validated.reason };
    }

    const dedupKey =
      trigger.dedupKey ?? `${trigger.triggerId}:${validated.normalizedUrl}:${trigger.eventFilter}`;
    if (seenDedupKeys.has(dedupKey)) {
      deduplicatedTriggersSkipped += 1;
      continue;
    }
    seenDedupKeys.add(dedupKey);

    const breakerOpen = downstreamBreakers.isOpen(tenantId, validated.targetHost);
    const deliveryState: ScheduledWebhookDelivery["deliveryState"] = degraded
      ? "DEGRADED_QUEUED"
      : breakerOpen
        ? "CIRCUIT_OPEN_DEFERRED"
        : "SCHEDULED";

    const backoffSchedule = computeBackoffSchedule(
      `${tenantId}|${dedupKey}|${trigger.cronExpression}`,
      trigger.maxRetries,
      trigger.baseDelayMs,
      trigger.maxDelayMs,
    );

    scheduledDeliveries.push({
      triggerId: trigger.triggerId,
      dedupKey,
      targetHost: validated.targetHost,
      targetUrl: validated.normalizedUrl,
      eventFilter: trigger.eventFilter,
      cronExpression: trigger.cronExpression,
      deliveryState,
      backoffSchedule,
    });
  }

  return {
    ok: true,
    result: {
      cohortName: input.cohortName,
      windowDays: input.windowDays,
      overallConversionRateBps,
      stages,
      transitions,
      bottleneck,
      scheduledDeliveries,
      deduplicatedTriggersSkipped,
      degradedFallbackUsed: degraded,
      latencyMs: measureLatencyMs(start),
    },
  };
}

export async function handleF07List(request: NextRequest, overrides?: F07HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? limitParam : 50;
  const rows = await deps.repo.list(auth.principal.tenantId, limit);
  const usageTotal = await deps.usageLedger.sumUsage(auth.principal.tenantId, F07_FEATURE_CODE);
  return jsonNoStore({
    feature: F07_FEATURE_CODE,
    tenantId: auth.principal.tenantId,
    degraded: deps.resilience.isDegraded(auth.principal.tenantId),
    usageUnitsTotal: usageTotal,
    items: rows,
  });
}

export async function handleF07Create(request: NextRequest, overrides?: F07HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!deps.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Per-tenant rate limit exceeded." } },
      429,
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateFunnelAnalyticsSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() ||
    `auto-${computePayloadHash(parsed.data).slice(0, 24)}`;
  const payloadHash = computePayloadHash(parsed.data);

  const existing = await deps.repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "RESOURCE_DELETED",
            message: "Funnel analytics run was soft-deleted and cannot be resurrected.",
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
            message: "Idempotency-Key already used with a different payload.",
          },
        },
        409,
      );
    }
    return jsonNoStore(
      {
        feature: F07_FEATURE_CODE,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F07_EVENT_TYPE, F07_SOURCE, existing.id, existing.resultJson),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runFunnelAnalyticsEngine(
    auth.principal.tenantId,
    parsed.data,
    degraded,
    deps.downstreamBreakers,
  );
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: "SSRF_BLOCKED_URL",
          message: computed.reason,
          invalidUrl: computed.invalidUrl,
        },
      },
      400,
    );
  }

  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    "GENESIS",
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const created = await deps.repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    conversionRateBps: computed.result.overallConversionRateBps,
    scheduledTriggers: computed.result.scheduledDeliveries.length,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await deps.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F07_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: parsed.data.stageMetrics.length + computed.result.scheduledDeliveries.length,
  });

  return jsonNoStore(
    {
      feature: F07_FEATURE_CODE,
      replayed: false,
      record: created,
      event: buildCloudEvent(F07_EVENT_TYPE, F07_SOURCE, created.id, computed.result),
    },
    201,
  );
}

export async function handleF07Get(
  request: NextRequest,
  id: string,
  overrides?: F07HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Funnel analytics run not found." } },
      404,
    );
  }
  return jsonNoStore({ feature: F07_FEATURE_CODE, record: row });
}

export async function handleF07Patch(
  request: NextRequest,
  id: string,
  overrides?: F07HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = UpdateFunnelAnalyticsSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const existing = await deps.repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Funnel analytics run not found." } },
      404,
    );
  }

  const prevPayload = existing.payloadJson as CreateFunnelAnalyticsInput;
  const merged: CreateFunnelAnalyticsInput = {
    cohortName: parsed.data.cohortName ?? prevPayload.cohortName,
    windowDays: parsed.data.windowDays ?? prevPayload.windowDays,
    stageMetrics: parsed.data.stageMetrics ?? prevPayload.stageMetrics,
    webhookTriggers: parsed.data.webhookTriggers ?? prevPayload.webhookTriggers,
    slaThresholdHours: parsed.data.slaThresholdHours ?? prevPayload.slaThresholdHours,
  };

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runFunnelAnalyticsEngine(
    auth.principal.tenantId,
    merged,
    degraded,
    deps.downstreamBreakers,
  );
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: "SSRF_BLOCKED_URL",
          message: computed.reason,
          invalidUrl: computed.invalidUrl,
        },
      },
      400,
    );
  }

  const payloadHash = computePayloadHash(merged);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const updated = await deps.repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status,
    payloadHash,
    conversionRateBps: computed.result.overallConversionRateBps,
    scheduledTriggers: computed.result.scheduledDeliveries.length,
    payloadJson: merged as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic lock failed: expectedVersion does not match current version.",
        },
      },
      409,
    );
  }

  return jsonNoStore({
    feature: F07_FEATURE_CODE,
    record: updated,
    event: buildCloudEvent(F07_EVENT_TYPE, F07_SOURCE, updated.id, computed.result),
  });
}

export async function handleF07Delete(
  request: NextRequest,
  id: string,
  overrides?: F07HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await deps.repo.softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      {
        error: {
          code: "NOT_FOUND",
          message: "Funnel analytics run not found or already deleted.",
        },
      },
      404,
    );
  }

  return jsonNoStore({
    feature: F07_FEATURE_CODE,
    deleted: true,
    id,
    usageRefunded: false,
  });
}

export async function handleF07Stream(
  request: NextRequest,
  id: string,
  overrides?: F07HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Funnel analytics run not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F07_EVENT_TYPE, F07_SOURCE, row.id, {
      stage: "CHECKPOINT_VERIFIED",
      version: row.version,
      conversionRateBps: row.conversionRateBps,
      scheduledTriggers: row.scheduledTriggers,
      auditChecksum: row.auditChecksum,
    }),
    buildCloudEvent(F07_EVENT_TYPE, F07_SOURCE, row.id, {
      stage: row.status,
      result: row.resultJson,
    }),
  ];
  return createSseResponse(events);
}
