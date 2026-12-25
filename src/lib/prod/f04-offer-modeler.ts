import "server-only";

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
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  PrismaOfferModelerRepository,
  PrismaUsageLedgerRepository,
  type FeatureStateRepository,
  type OfferModelRow,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";

export const F04_EVENT_TYPE = "com.vitatalent.r06.total_comp_equity_offer_modeler.v1";
export const F04_FEATURE_CODE = "R06-F04";
const F04_SOURCE = "/api/v2/interview_help_2_0/total-comp-equity-offer-modeler";

const STANDARD_VESTING: readonly [number, number, number, number] = [25, 25, 25, 25];
const BACKLOADED_VESTING: readonly [number, number, number, number] = [5, 15, 40, 40];

const CORE_GROUNDING_FIELDS = new Set<string>([
  "baseSalary",
  "equityGrantTotal",
  "annualBonusPercent",
  "signOnBonusYear1",
  "vestingSchedule",
]);

const VestingScheduleSchema = z.enum(["standard", "backloaded", "custom"]);

const CustomVestingTupleSchema = z.tuple([
  z.number().finite().min(0).max(100),
  z.number().finite().min(0).max(100),
  z.number().finite().min(0).max(100),
  z.number().finite().min(0).max(100),
]);

const EquityMultipliersSchema = z.object({
  bear: z.number().finite().min(0).max(10).default(0.5),
  base: z.number().finite().min(0).max(10).default(1.0),
  bull: z.number().finite().min(0).max(20).default(2.0),
});

const SourceSpanSchema = z.object({
  field: z.string().min(1).max(60),
  sourceRef: z.string().min(2).max(160),
  snippet: z.string().min(1).max(240),
  verified: z.boolean().default(true),
});

function validateCustomVestingSum(
  vestingSchedule: "standard" | "backloaded" | "custom" | undefined,
  customVestingPercents: readonly [number, number, number, number] | undefined,
  ctx: z.RefinementCtx,
  requireWhenCustom: boolean,
): void {
  if (vestingSchedule === "custom" && !customVestingPercents && requireWhenCustom) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["customVestingPercents"],
      message: "customVestingPercents is required when vestingSchedule is 'custom'.",
    });
    return;
  }
  if (customVestingPercents) {
    const sum =
      customVestingPercents[0] +
      customVestingPercents[1] +
      customVestingPercents[2] +
      customVestingPercents[3];
    if (Math.abs(sum - 100) > 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["customVestingPercents"],
        message: "customVestingPercents must sum to 100.",
      });
    }
  }
}

export const CreateOfferModelSchema = z
  .object({
    companyName: z.string().min(1).max(120),
    roleTitle: z.string().min(2).max(160),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .default("USD"),
    baseSalary: z.number().finite().min(0).max(5_000_000),
    annualBonusPercent: z.number().finite().min(0).max(200).default(0),
    signOnBonusYear1: z.number().finite().min(0).max(2_000_000).default(0),
    signOnBonusYear2: z.number().finite().min(0).max(2_000_000).default(0),
    equityGrantTotal: z.number().finite().min(0).max(50_000_000),
    vestingSchedule: VestingScheduleSchema.default("standard"),
    customVestingPercents: CustomVestingTupleSchema.optional(),
    effectiveTaxRate: z.number().finite().min(0).max(0.75).default(0.32),
    equityMultipliers: EquityMultipliersSchema.default({ bear: 0.5, base: 1.0, bull: 2.0 }),
    sourceSpans: z.array(SourceSpanSchema).max(20).default([]),
  })
  .superRefine((data, ctx) => {
    validateCustomVestingSum(data.vestingSchedule, data.customVestingPercents, ctx, true);
  });

export const UpdateOfferModelSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    companyName: z.string().min(1).max(120).optional(),
    roleTitle: z.string().min(2).max(160).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    baseSalary: z.number().finite().min(0).max(5_000_000).optional(),
    annualBonusPercent: z.number().finite().min(0).max(200).optional(),
    signOnBonusYear1: z.number().finite().min(0).max(2_000_000).optional(),
    signOnBonusYear2: z.number().finite().min(0).max(2_000_000).optional(),
    equityGrantTotal: z.number().finite().min(0).max(50_000_000).optional(),
    vestingSchedule: VestingScheduleSchema.optional(),
    customVestingPercents: CustomVestingTupleSchema.optional(),
    effectiveTaxRate: z.number().finite().min(0).max(0.75).optional(),
    equityMultipliers: EquityMultipliersSchema.optional(),
    sourceSpans: z.array(SourceSpanSchema).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    validateCustomVestingSum(data.vestingSchedule, data.customVestingPercents, ctx, false);
  });

export type VestingScheduleType = z.infer<typeof VestingScheduleSchema>;
export type SourceSpanInput = z.infer<typeof SourceSpanSchema>;
export type CreateOfferModelInput = z.infer<typeof CreateOfferModelSchema>;
export type UpdateOfferModelInput = z.infer<typeof UpdateOfferModelSchema>;

export interface GroundedSourceSpan {
  readonly field: string;
  readonly sourceRef: string;
  readonly snippet: string;
  readonly verified: boolean;
  readonly spanHash: string;
}

export interface YearCompBreakdown {
  readonly year: 1 | 2 | 3 | 4;
  readonly vestingPercent: number;
  readonly baseSalary: number;
  readonly annualBonus: number;
  readonly signOnBonus: number;
  readonly equityBase: number;
  readonly grossTotalComp: number;
  readonly estimatedTax: number;
  readonly netTotalComp: number;
}

export interface OfferScenarioSummary {
  readonly label: "bear" | "base" | "bull";
  readonly equityMultiplier: number;
  readonly fourYearEquity: number;
  readonly fourYearGrossTotalComp: number;
  readonly annualizedGrossTotalComp: number;
  readonly annualizedNetTotalComp: number;
}

export interface OfferModelResult {
  readonly companyName: string;
  readonly roleTitle: string;
  readonly currency: string;
  readonly vestingSchedule: VestingScheduleType;
  readonly vestingPercents: readonly [number, number, number, number];
  readonly annualBonusAmount: number;
  readonly signOnTotal: number;
  readonly signOnAmortizedAnnual: number;
  readonly effectiveTaxRate: number;
  readonly yearlySchedule: readonly YearCompBreakdown[];
  readonly scenarios: {
    readonly bear: OfferScenarioSummary;
    readonly base: OfferScenarioSummary;
    readonly bull: OfferScenarioSummary;
  };
  readonly totalCompAnnual: number;
  readonly netCompAnnual: number;
  readonly confidenceScore: number;
  readonly grounding: {
    readonly verifiedSpanCount: number;
    readonly totalSpanCount: number;
    readonly groundedFields: readonly string[];
    readonly sourceSpans: readonly GroundedSourceSpan[];
  };
  readonly degradedFallbackUsed: boolean;
  readonly latencyMs: number;
}

export interface F04HandlerDeps {
  readonly repo?: FeatureStateRepository<
    OfferModelRow,
    { totalCompAnnual: number; confidenceScore: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController();

function getDeps(overrides?: F04HandlerDeps) {
  return {
    repo: overrides?.repo ?? new PrismaOfferModelerRepository(),
    usageLedger: overrides?.usageLedger ?? new PrismaUsageLedgerRepository(),
    authDeps: overrides?.authDeps,
    resilience: overrides?.resilience ?? defaultResilience,
    hmacKey: overrides?.hmacKey,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function resolveVestingPercents(
  schedule: VestingScheduleType,
  custom?: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  if (schedule === "backloaded") return BACKLOADED_VESTING;
  if (schedule === "custom" && custom) return custom;
  return STANDARD_VESTING;
}

function buildScenario(
  label: "bear" | "base" | "bull",
  multiplier: number,
  fourYearCash: number,
  equityGrantTotal: number,
  effectiveTaxRate: number,
): OfferScenarioSummary {
  const fourYearEquity = round2(equityGrantTotal * multiplier);
  const fourYearGrossTotalComp = round2(fourYearCash + fourYearEquity);
  const annualizedGrossTotalComp = round2(fourYearGrossTotalComp / 4);
  const annualizedNetTotalComp = round2(annualizedGrossTotalComp * (1 - effectiveTaxRate));
  return {
    label,
    equityMultiplier: multiplier,
    fourYearEquity,
    fourYearGrossTotalComp,
    annualizedGrossTotalComp,
    annualizedNetTotalComp,
  };
}

export function computeOfferModel(
  input: CreateOfferModelInput,
  degraded: boolean,
): OfferModelResult {
  const start = performance.now();
  const vestingPercents = resolveVestingPercents(input.vestingSchedule, input.customVestingPercents);
  const annualBonusAmount = round2(input.baseSalary * (input.annualBonusPercent / 100));
  const signOnByYear: readonly [number, number, number, number] = [
    input.signOnBonusYear1,
    input.signOnBonusYear2,
    0,
    0,
  ];
  const signOnTotal = round2(input.signOnBonusYear1 + input.signOnBonusYear2);
  const signOnAmortizedAnnual = round2(signOnTotal / 4);

  const bearMult = degraded ? Math.min(input.equityMultipliers.bear, 0.5) : input.equityMultipliers.bear;
  const baseMult = input.equityMultipliers.base;
  const bullMult = degraded ? Math.min(input.equityMultipliers.bull, 1.5) : input.equityMultipliers.bull;

  const yearlySchedule: YearCompBreakdown[] = ([1, 2, 3, 4] as const).map((year, idx) => {
    const vestingPercent = vestingPercents[idx];
    const signOnBonus = signOnByYear[idx];
    const equityBase = round2(input.equityGrantTotal * (vestingPercent / 100) * baseMult);
    const grossTotalComp = round2(input.baseSalary + annualBonusAmount + signOnBonus + equityBase);
    const estimatedTax = round2(grossTotalComp * input.effectiveTaxRate);
    const netTotalComp = round2(grossTotalComp - estimatedTax);
    return {
      year,
      vestingPercent,
      baseSalary: input.baseSalary,
      annualBonus: annualBonusAmount,
      signOnBonus,
      equityBase,
      grossTotalComp,
      estimatedTax,
      netTotalComp,
    };
  });

  const fourYearCash = round2((input.baseSalary + annualBonusAmount) * 4 + signOnTotal);
  const bear = buildScenario("bear", bearMult, fourYearCash, input.equityGrantTotal, input.effectiveTaxRate);
  const base = buildScenario("base", baseMult, fourYearCash, input.equityGrantTotal, input.effectiveTaxRate);
  const bull = buildScenario("bull", bullMult, fourYearCash, input.equityGrantTotal, input.effectiveTaxRate);

  const groundedSpans: GroundedSourceSpan[] = input.sourceSpans.map((span) => ({
    field: span.field,
    sourceRef: span.sourceRef,
    snippet: span.snippet,
    verified: span.verified,
    spanHash: sha256Hex(`${span.field}|${span.sourceRef}|${span.snippet}`),
  }));

  const verifiedCoreFields = new Set<string>();
  let verifiedSpanCount = 0;
  for (const span of groundedSpans) {
    if (span.verified) {
      verifiedSpanCount += 1;
      if (CORE_GROUNDING_FIELDS.has(span.field)) {
        verifiedCoreFields.add(span.field);
      }
    }
  }

  const taxCalibrationBonus =
    input.effectiveTaxRate >= 0.1 && input.effectiveTaxRate <= 0.55 ? 5 : 0;
  const rawConfidence = 45 + verifiedCoreFields.size * 10 + taxCalibrationBonus;
  const confidenceScore = Math.max(
    0,
    Math.min(degraded ? 75 : 100, Math.round(rawConfidence)),
  );

  return {
    companyName: input.companyName,
    roleTitle: input.roleTitle,
    currency: input.currency,
    vestingSchedule: input.vestingSchedule,
    vestingPercents,
    annualBonusAmount,
    signOnTotal,
    signOnAmortizedAnnual,
    effectiveTaxRate: input.effectiveTaxRate,
    yearlySchedule,
    scenarios: { bear, base, bull },
    totalCompAnnual: Math.round(base.annualizedGrossTotalComp),
    netCompAnnual: Math.round(base.annualizedNetTotalComp),
    confidenceScore,
    grounding: {
      verifiedSpanCount,
      totalSpanCount: groundedSpans.length,
      groundedFields: Array.from(verifiedCoreFields).sort(),
      sourceSpans: groundedSpans,
    },
    degradedFallbackUsed: degraded,
    latencyMs: measureLatencyMs(start),
  };
}

export async function handleF04List(request: NextRequest, overrides?: F04HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? limitParam : 50;
  const rows = await deps.repo.list(auth.principal.tenantId, limit);
  const usageTotal = await deps.usageLedger.sumUsage(auth.principal.tenantId, F04_FEATURE_CODE);
  return jsonNoStore({
    feature: F04_FEATURE_CODE,
    tenantId: auth.principal.tenantId,
    degraded: deps.resilience.isDegraded(auth.principal.tenantId),
    usageUnitsTotal: usageTotal,
    items: rows,
  });
}

export async function handleF04Create(request: NextRequest, overrides?: F04HandlerDeps) {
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

  const parsed = CreateOfferModelSchema.safeParse(rawBody);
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
        feature: F04_FEATURE_CODE,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F04_EVENT_TYPE, F04_SOURCE, existing.id, existing.resultJson),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const result = computeOfferModel(parsed.data, degraded);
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
    totalCompAnnual: result.totalCompAnnual,
    confidenceScore: result.confidenceScore,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await deps.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F04_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1 + parsed.data.sourceSpans.length,
  });

  return jsonNoStore(
    {
      feature: F04_FEATURE_CODE,
      replayed: false,
      record: created,
      event: buildCloudEvent(F04_EVENT_TYPE, F04_SOURCE, created.id, result),
    },
    201,
  );
}

export async function handleF04Get(
  request: NextRequest,
  id: string,
  overrides?: F04HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Offer model run not found." } },
      404,
    );
  }
  return jsonNoStore({ feature: F04_FEATURE_CODE, record: row });
}

export async function handleF04Patch(
  request: NextRequest,
  id: string,
  overrides?: F04HandlerDeps,
) {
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

  const parsed = UpdateOfferModelSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const existing = await deps.repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Offer model run not found." } },
      404,
    );
  }

  const prevPayload = existing.payloadJson as CreateOfferModelInput;
  const mergedCandidate = {
    companyName: parsed.data.companyName ?? prevPayload.companyName,
    roleTitle: parsed.data.roleTitle ?? prevPayload.roleTitle,
    currency: parsed.data.currency ?? prevPayload.currency,
    baseSalary: parsed.data.baseSalary ?? prevPayload.baseSalary,
    annualBonusPercent: parsed.data.annualBonusPercent ?? prevPayload.annualBonusPercent,
    signOnBonusYear1: parsed.data.signOnBonusYear1 ?? prevPayload.signOnBonusYear1,
    signOnBonusYear2: parsed.data.signOnBonusYear2 ?? prevPayload.signOnBonusYear2,
    equityGrantTotal: parsed.data.equityGrantTotal ?? prevPayload.equityGrantTotal,
    vestingSchedule: parsed.data.vestingSchedule ?? prevPayload.vestingSchedule,
    customVestingPercents: parsed.data.customVestingPercents ?? prevPayload.customVestingPercents,
    effectiveTaxRate: parsed.data.effectiveTaxRate ?? prevPayload.effectiveTaxRate,
    equityMultipliers: parsed.data.equityMultipliers ?? prevPayload.equityMultipliers,
    sourceSpans: parsed.data.sourceSpans ?? prevPayload.sourceSpans,
  };

  const validatedMerged = CreateOfferModelSchema.safeParse(mergedCandidate);
  if (!validatedMerged.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: validatedMerged.error.flatten() } },
      400,
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const result = computeOfferModel(validatedMerged.data, degraded);
  const payloadHash = computePayloadHash(validatedMerged.data);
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
    totalCompAnnual: result.totalCompAnnual,
    confidenceScore: result.confidenceScore,
    payloadJson: validatedMerged.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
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
    feature: F04_FEATURE_CODE,
    record: updated,
    event: buildCloudEvent(F04_EVENT_TYPE, F04_SOURCE, updated.id, result),
  });
}

export async function handleF04Delete(
  request: NextRequest,
  id: string,
  overrides?: F04HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Offer model run not found or already deleted." } },
      404,
    );
  }

  return jsonNoStore({
    feature: F04_FEATURE_CODE,
    deleted: true,
    id,
    usageRefunded: false,
  });
}

export async function handleF04Stream(
  request: NextRequest,
  id: string,
  overrides?: F04HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Offer model run not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F04_EVENT_TYPE, F04_SOURCE, row.id, {
      stage: "CHECKPOINT_VERIFIED",
      version: row.version,
      auditChecksum: row.auditChecksum,
      totalCompAnnual: row.totalCompAnnual,
      confidenceScore: row.confidenceScore,
    }),
    buildCloudEvent(F04_EVENT_TYPE, F04_SOURCE, row.id, {
      stage: row.status,
      result: row.resultJson,
    }),
  ];
  return createSseResponse(events);
}
