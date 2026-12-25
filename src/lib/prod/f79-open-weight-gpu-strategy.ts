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
  type OpenWeightGpuPlanRow,
  PrismaOpenWeightGpuPlanRepository,
} from "@/lib/prod/batch16-repositories";

export const F79_FEATURE_CODE = "R06-F79";
export const F79_EVENT_TYPE = "com.vitatalent.r06.open_weight_ai_model_gpu_strategy.v1";
export const F79_EVENT_SOURCE = "/api/v2/prod/open-weight-gpu-strategy";
const F79_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const ModelFamilySchema = z.enum([
  "Qwen2.5-7B",
  "Llama-3.1-8B",
  "Mistral-Nemo-12B",
  "DeepSeek-R1-Distill-14B",
]);

export const FineTuneMethodSchema = z.enum(["QLORA_4BIT", "LORA_BF16", "FULL_BF16"]);

export const GpuTierSchema = z.enum(["L4_24GB", "A100_80GB", "H100_80GB"]);

export type ModelFamily = z.infer<typeof ModelFamilySchema>;
export type FineTuneMethod = z.infer<typeof FineTuneMethodSchema>;
export type GpuTier = z.infer<typeof GpuTierSchema>;

export const CreateOpenWeightGpuPlanSchema = z
  .object({
    modelFamily: ModelFamilySchema,
    method: FineTuneMethodSchema,
    datasetTokensMillions: z.number().finite().min(0.1).max(10_000),
    targetGpuTier: GpuTierSchema,
    epochs: z.number().int().min(1).max(10).default(1),
    sequenceLength: z.number().int().min(512).max(32_768).default(4096),
    batchSize: z.number().int().min(1).max(64).default(4),
    planLabel: z.string().trim().min(2).max(120).optional(),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const PatchOpenWeightGpuPlanSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    status: z.enum(["PLANNED", "APPROVED", "DEGRADED_FALLBACK", "ARCHIVED"]).optional(),
    targetGpuTier: GpuTierSchema.optional(),
    method: FineTuneMethodSchema.optional(),
    datasetTokensMillions: z.number().finite().min(0.1).max(10_000).optional(),
    epochs: z.number().int().min(1).max(10).optional(),
  })
  .strict();

export type CreateOpenWeightGpuPlanInput = z.infer<typeof CreateOpenWeightGpuPlanSchema>;
export type PatchOpenWeightGpuPlanInput = z.infer<typeof PatchOpenWeightGpuPlanSchema>;

interface ModelSpec {
  readonly paramsBillions: number;
  readonly licenseClass: string;
}

interface MethodSpec {
  readonly bytesPerParam: number;
  readonly optimizerOverheadGb: number;
  readonly activationFactor: number;
  readonly throughputFactor: number;
  readonly defaultDeploymentQuant: string;
  readonly servingNotes: string;
}

interface GpuTierSpec {
  readonly vramGb: number;
  readonly hourlyRateUsd: number;
  readonly baseThroughputTokensPerSec: number;
  readonly interconnect: string;
}

const MODEL_SPECS: Record<ModelFamily, ModelSpec> = {
  "Qwen2.5-7B": { paramsBillions: 7.6, licenseClass: "Apache-2.0" },
  "Llama-3.1-8B": { paramsBillions: 8.0, licenseClass: "Llama-3.1-Community" },
  "Mistral-Nemo-12B": { paramsBillions: 12.2, licenseClass: "Apache-2.0" },
  "DeepSeek-R1-Distill-14B": { paramsBillions: 14.8, licenseClass: "MIT" },
};

const METHOD_SPECS: Record<FineTuneMethod, MethodSpec> = {
  QLORA_4BIT: {
    bytesPerParam: 0.65,
    optimizerOverheadGb: 2.0,
    activationFactor: 0.35,
    throughputFactor: 0.85,
    defaultDeploymentQuant: "AWQ_4BIT_INT4",
    servingNotes: "NF4 double-quant base weights with paged AdamW 8-bit; deploy merged AWQ 4-bit on vLLM.",
  },
  LORA_BF16: {
    bytesPerParam: 2.2,
    optimizerOverheadGb: 3.5,
    activationFactor: 0.55,
    throughputFactor: 1.0,
    defaultDeploymentQuant: "FP8_DYNAMIC_OR_AWQ_4BIT",
    servingNotes: "BF16 frozen base with rank-16/32 LoRA adapters; merge or serve multi-LoRA with FP8 KV cache.",
  },
  FULL_BF16: {
    bytesPerParam: 14.0,
    optimizerOverheadGb: 4.0,
    activationFactor: 1.1,
    throughputFactor: 0.72,
    defaultDeploymentQuant: "FP8_DYNAMIC_OR_BF16",
    servingNotes: "Full parameter BF16 + FP32 optimizer states; use ZeRO-3/FSDP across nodes when exceeding 1 GPU.",
  },
};

const GPU_TIER_SPECS: Record<GpuTier, GpuTierSpec> = {
  L4_24GB: {
    vramGb: 24,
    hourlyRateUsd: 0.7,
    baseThroughputTokensPerSec: 4_200,
    interconnect: "PCIe-Gen4",
  },
  A100_80GB: {
    vramGb: 80,
    hourlyRateUsd: 2.4,
    baseThroughputTokensPerSec: 14_500,
    interconnect: "NVLink-SXM4",
  },
  H100_80GB: {
    vramGb: 80,
    hourlyRateUsd: 4.5,
    baseThroughputTokensPerSec: 31_000,
    interconnect: "NVLink-SXM5",
  },
};

export interface OpenWeightGpuPlanResult {
  readonly modelFamily: ModelFamily;
  readonly licenseClass: string;
  readonly method: FineTuneMethod;
  readonly datasetTokensMillions: number;
  readonly epochs: number;
  readonly sequenceLength: number;
  readonly batchSize: number;
  readonly targetGpuTier: GpuTier;
  readonly targetGpuVramGb: number;
  readonly estimatedVramGb: number;
  readonly estimatedRunCostUsd: number;
  readonly estimatedDurationHours: number;
  readonly fitsSingleGpu: boolean;
  readonly recommendedGpuCount: number;
  readonly recommendedQuantization: string;
  readonly estimatedQuantizedDeploymentVramGb: number;
  readonly recommendedDeploymentStrategy: string;
  readonly interconnect: string;
  readonly planDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F79HandlerDeps {
  readonly repo?: FeatureStateRepository<
    OpenWeightGpuPlanRow,
    { readonly estimatedVramGb: number; readonly estimatedRunCostUsd: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeOpenWeightGpuPlan(
  input: Pick<
    CreateOpenWeightGpuPlanInput,
    | "modelFamily"
    | "method"
    | "datasetTokensMillions"
    | "targetGpuTier"
    | "epochs"
    | "sequenceLength"
    | "batchSize"
  >,
  degraded: boolean,
): OpenWeightGpuPlanResult {
  const modelSpec = MODEL_SPECS[input.modelFamily];
  const methodSpec = METHOD_SPECS[input.method];
  const gpuSpec = GPU_TIER_SPECS[input.targetGpuTier];

  const baseWeightVramGb = modelSpec.paramsBillions * methodSpec.bytesPerParam;
  const activationVramGb =
    modelSpec.paramsBillions *
    0.25 *
    (input.sequenceLength / 4096) *
    Math.sqrt(input.batchSize) *
    methodSpec.activationFactor;
  const estimatedVramGb = round2(
    baseWeightVramGb + methodSpec.optimizerOverheadGb + activationVramGb,
  );

  const fitsSingleGpu = estimatedVramGb <= gpuSpec.vramGb;
  const recommendedGpuCount = fitsSingleGpu
    ? 1
    : Math.max(2, Math.ceil(estimatedVramGb / (gpuSpec.vramGb * 0.85)));

  const relativeModelFactor = modelSpec.paramsBillions / 7.6;
  const scalingEfficiency = recommendedGpuCount === 1 ? 1.0 : 0.88;
  const effectiveTokensPerSec = Math.max(
    500,
    (gpuSpec.baseThroughputTokensPerSec / relativeModelFactor) *
      methodSpec.throughputFactor *
      recommendedGpuCount *
      scalingEfficiency,
  );

  const totalTokens = input.datasetTokensMillions * 1_000_000 * input.epochs;
  const estimatedDurationHours = round2(Math.max(0.05, totalTokens / effectiveTokensPerSec / 3600));
  const estimatedRunCostUsd = round2(
    Math.max(0.05, estimatedDurationHours * gpuSpec.hourlyRateUsd * recommendedGpuCount),
  );

  const recommendedQuantization = fitsSingleGpu
    ? methodSpec.defaultDeploymentQuant
    : "GPTQ_4BIT_OR_AWQ_4BIT";
  const estimatedQuantizedDeploymentVramGb = round2(modelSpec.paramsBillions * 0.72 + 2.5);

  const fallbackSuffix = degraded
    ? " [DEGRADED_FALLBACK: static offline sizing coefficients applied]"
    : "";
  const recommendedDeploymentStrategy = fitsSingleGpu
    ? `${input.modelFamily} (${input.method}) fits on 1x ${input.targetGpuTier}; serve ${recommendedQuantization} (~${estimatedQuantizedDeploymentVramGb} GB VRAM). ${methodSpec.servingNotes}${fallbackSuffix}`
    : `${input.modelFamily} (${input.method}) exceeds 1x ${input.targetGpuTier} (${gpuSpec.vramGb} GB); shard across ${recommendedGpuCount}x ${input.targetGpuTier} via ${gpuSpec.interconnect} (FSDP/ZeRO-3) and deploy as ${recommendedQuantization} (~${estimatedQuantizedDeploymentVramGb} GB VRAM).${fallbackSuffix}`;

  const digestMaterial = {
    modelFamily: input.modelFamily,
    method: input.method,
    datasetTokensMillions: input.datasetTokensMillions,
    epochs: input.epochs,
    sequenceLength: input.sequenceLength,
    batchSize: input.batchSize,
    targetGpuTier: input.targetGpuTier,
    estimatedVramGb,
    estimatedRunCostUsd,
    fitsSingleGpu,
    recommendedGpuCount,
    recommendedQuantization,
    degraded,
  };
  const planDigestSha256 = sha256Hex(canonicalJson(digestMaterial));

  return {
    modelFamily: input.modelFamily,
    licenseClass: modelSpec.licenseClass,
    method: input.method,
    datasetTokensMillions: input.datasetTokensMillions,
    epochs: input.epochs,
    sequenceLength: input.sequenceLength,
    batchSize: input.batchSize,
    targetGpuTier: input.targetGpuTier,
    targetGpuVramGb: gpuSpec.vramGb,
    estimatedVramGb,
    estimatedRunCostUsd,
    estimatedDurationHours,
    fitsSingleGpu,
    recommendedGpuCount,
    recommendedQuantization,
    estimatedQuantizedDeploymentVramGb,
    recommendedDeploymentStrategy,
    interconnect: gpuSpec.interconnect,
    planDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F79HandlerDeps) {
  return deps?.repo ?? new PrismaOpenWeightGpuPlanRepository();
}

function getLedger(deps?: F79HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F79HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: OpenWeightGpuPlanRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    estimatedVramGb: row.estimatedVramGb,
    estimatedRunCostUsd: row.estimatedRunCostUsd,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF79List(
  request: Request,
  deps?: F79HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F79_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F79_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF79Create(
  request: Request,
  deps?: F79HandlerDeps,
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
          message: "Tenant rate limit exceeded for open-weight GPU strategy planner",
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

  const parsed = CreateOpenWeightGpuPlanSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid open-weight GPU strategy payload",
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
        { error: { code: "NOT_FOUND", message: "Archived GPU strategy plan cannot be resurrected" } },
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
      F79_EVENT_TYPE,
      F79_EVENT_SOURCE,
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

  const result = computeOpenWeightGpuPlan(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "PLANNED";
  const auditChecksum = computeChainedAuditChecksum(
    F79_GENESIS_CHECKSUM,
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
    estimatedVramGb: result.estimatedVramGb,
    estimatedRunCostUsd: result.estimatedRunCostUsd,
    payloadJson: {
      modelFamily: parsed.data.modelFamily,
      method: parsed.data.method,
      datasetTokensMillions: parsed.data.datasetTokensMillions,
      targetGpuTier: parsed.data.targetGpuTier,
      epochs: parsed.data.epochs,
      sequenceLength: parsed.data.sequenceLength,
      batchSize: parsed.data.batchSize,
      ...(parsed.data.planLabel !== undefined ? { planLabel: parsed.data.planLabel } : {}),
    } as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F79_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F79_EVENT_TYPE, F79_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF79Get(
  request: Request,
  id: string,
  deps?: F79HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "GPU strategy plan not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF79Patch(
  request: Request,
  id: string,
  deps?: F79HandlerDeps,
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

  const parsed = PatchOpenWeightGpuPlanSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid GPU strategy plan patch payload",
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
      { error: { code: "NOT_FOUND", message: "GPU strategy plan not found" } },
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

  const prevResult = existing.resultJson as unknown as OpenWeightGpuPlanResult;
  const shouldRecompute =
    parsed.data.targetGpuTier !== undefined ||
    parsed.data.method !== undefined ||
    parsed.data.datasetTokensMillions !== undefined ||
    parsed.data.epochs !== undefined;

  const nextResult = shouldRecompute
    ? computeOpenWeightGpuPlan(
        {
          modelFamily: prevResult.modelFamily,
          method: parsed.data.method ?? prevResult.method,
          datasetTokensMillions:
            parsed.data.datasetTokensMillions ?? prevResult.datasetTokensMillions,
          targetGpuTier: parsed.data.targetGpuTier ?? prevResult.targetGpuTier,
          epochs: parsed.data.epochs ?? prevResult.epochs,
          sequenceLength: prevResult.sequenceLength,
          batchSize: prevResult.batchSize,
        },
        existing.degradedFallbackUsed,
      )
    : prevResult;

  const nextStatus = parsed.data.status ?? existing.status;
  const nextPayloadObj = {
    ...(existing.payloadJson as unknown as Record<string, unknown>),
    method: nextResult.method,
    targetGpuTier: nextResult.targetGpuTier,
    datasetTokensMillions: nextResult.datasetTokensMillions,
    epochs: nextResult.epochs,
  };
  const nextPayloadHash = shouldRecompute
    ? computePayloadHash(nextPayloadObj)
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
    estimatedVramGb: nextResult.estimatedVramGb,
    estimatedRunCostUsd: nextResult.estimatedRunCostUsd,
    payloadJson: nextPayloadObj as unknown as Prisma.InputJsonValue,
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

  const event = buildCloudEvent(F79_EVENT_TYPE, F79_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF79Delete(
  request: Request,
  id: string,
  deps?: F79HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "GPU strategy plan not found" } },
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

export async function handleF79Stream(
  request: Request,
  id: string,
  deps?: F79HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "GPU strategy plan not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F79_EVENT_TYPE, F79_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
