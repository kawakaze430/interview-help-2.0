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
  PrismaUsageLedgerRepository,
  type FeatureStateRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaAiRoutingTraceRepository,
  type AiRoutingTraceRow,
} from "@/lib/prod/batch02-repositories";

export const F10_EVENT_TYPE = "com.vitatalent.r06.r38_unified_ai_router_dlp_guardrails.v1";
export const F10_FEATURE_CODE = "R06-F10";
export const F10_CONTRACT_ID = "contracts.ai.router.openai.v1";
const F10_SOURCE = "/api/v2/interview_help_2_0/r38-unified-ai-router-dlp-guardrails";

const AiProviderSchema = z.enum([
  "openai",
  "anthropic",
  "google",
  "azure_openai",
  "bedrock",
  "local_vllm",
]);

export const CandidateModelSchema = z.object({
  modelId: z.string().min(2).max(120),
  provider: AiProviderSchema,
  costPer1kTokensUsd: z.number().min(0).max(100),
  p99LatencyMs: z.number().min(1).max(60_000),
  qualityScore: z.number().min(0).max(100),
  regions: z.array(z.string().min(2).max(32)).min(1).max(20),
  zeroDataRetention: z.boolean(),
  supportsStreaming: z.boolean().default(true),
});

export const RoutingConstraintsSchema = z.object({
  maxCostPer1kTokensUsd: z.number().min(0).max(100).default(0.05),
  maxP99LatencyMs: z.number().min(1).max(60_000).default(2500),
  minQualityScore: z.number().min(0).max(100).default(70),
  requiredRegion: z.string().min(2).max(32).optional(),
  requireZeroDataRetention: z.boolean().default(true),
  optimizationObjective: z
    .enum(["balanced", "lowest_cost", "lowest_latency", "highest_quality"])
    .default("balanced"),
});

export const DlpPolicySchema = z.object({
  enabled: z.boolean().default(true),
  blockOnSecrets: z.boolean().default(false),
  redactionSalt: z.string().min(1).max(64).default("own04-dlp-v1"),
});

const DEFAULT_CONSTRAINTS: z.infer<typeof RoutingConstraintsSchema> = {
  maxCostPer1kTokensUsd: 0.05,
  maxP99LatencyMs: 2500,
  minQualityScore: 70,
  requireZeroDataRetention: true,
  optimizationObjective: "balanced",
};

const DEFAULT_DLP_POLICY: z.infer<typeof DlpPolicySchema> = {
  enabled: true,
  blockOnSecrets: false,
  redactionSalt: "own04-dlp-v1",
};

export const CreateAiRouterDlpSchema = z.object({
  contractVersion: z.literal(F10_CONTRACT_ID).default(F10_CONTRACT_ID),
  prompt: z.string().min(1).max(16_000),
  systemPrompt: z.string().max(4_000).optional(),
  estimatedTokens: z.number().int().min(1).max(128_000).default(1000),
  constraints: RoutingConstraintsSchema.default(DEFAULT_CONSTRAINTS),
  dlpPolicy: DlpPolicySchema.default(DEFAULT_DLP_POLICY),
  candidateModels: z.array(CandidateModelSchema).min(1).max(30).optional(),
});

export const UpdateAiRouterDlpSchema = z.object({
  expectedVersion: z.number().int().positive(),
  prompt: z.string().min(1).max(16_000).optional(),
  systemPrompt: z.string().max(4_000).optional(),
  estimatedTokens: z.number().int().min(1).max(128_000).optional(),
  constraints: RoutingConstraintsSchema.optional(),
  dlpPolicy: DlpPolicySchema.optional(),
  candidateModels: z.array(CandidateModelSchema).min(1).max(30).optional(),
});

export type CandidateModel = z.infer<typeof CandidateModelSchema>;
export type RoutingConstraints = z.infer<typeof RoutingConstraintsSchema>;
export type DlpPolicy = z.infer<typeof DlpPolicySchema>;
export type CreateAiRouterDlpInput = z.infer<typeof CreateAiRouterDlpSchema>;
export type UpdateAiRouterDlpInput = z.infer<typeof UpdateAiRouterDlpSchema>;

export type DlpFindingCategory =
  | "PRIVATE_KEY_HEADER"
  | "AWS_ACCESS_KEY"
  | "BEARER_TOKEN"
  | "API_TOKEN"
  | "US_SSN"
  | "CREDIT_CARD_PAN"
  | "EMAIL_ADDRESS";

export interface DlpRedactionFinding {
  readonly category: DlpFindingCategory;
  readonly field: "prompt" | "systemPrompt";
  readonly sha256Fingerprint: string;
  readonly replacementToken: string;
}

export interface DlpScanResult {
  readonly sanitizedPrompt: string;
  readonly sanitizedSystemPrompt?: string;
  readonly dlpRedactionsCount: number;
  readonly findings: readonly DlpRedactionFinding[];
  readonly blockedByPolicy: boolean;
}

export interface AiRouterDlpResult {
  readonly contractVersion: typeof F10_CONTRACT_ID;
  readonly selectedModel: string;
  readonly selectedProvider: string;
  readonly estimatedCostUsd: number;
  readonly selectedP99LatencyMs: number;
  readonly selectedQualityScore: number;
  readonly paretoFrontier: readonly string[];
  readonly fallbackChain: readonly string[];
  readonly rejectedModelsCount: number;
  readonly dlpRedactionsCount: number;
  readonly dlpFindings: readonly DlpRedactionFinding[];
  readonly sanitizedPrompt: string;
  readonly sanitizedSystemPrompt?: string;
  readonly blockedByDlpPolicy: boolean;
  readonly routerOverheadMs: number;
  readonly degradedFallbackUsed: boolean;
}

export type AiRoutingTraceRepo = FeatureStateRepository<
  AiRoutingTraceRow,
  { readonly selectedModel: string; readonly dlpRedactionsCount: number }
>;

export interface F10HandlerDeps {
  readonly repo?: AiRoutingTraceRepo;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

export const DEFAULT_AI_ROUTER_CATALOG: readonly CandidateModel[] = [
  {
    modelId: "gpt-4.1-mini",
    provider: "openai",
    costPer1kTokensUsd: 0.0008,
    p99LatencyMs: 420,
    qualityScore: 84,
    regions: ["us-east", "eu-west"],
    zeroDataRetention: true,
    supportsStreaming: true,
  },
  {
    modelId: "gpt-4.1",
    provider: "openai",
    costPer1kTokensUsd: 0.008,
    p99LatencyMs: 950,
    qualityScore: 94,
    regions: ["us-east", "eu-west"],
    zeroDataRetention: true,
    supportsStreaming: true,
  },
  {
    modelId: "claude-sonnet-4",
    provider: "anthropic",
    costPer1kTokensUsd: 0.009,
    p99LatencyMs: 1050,
    qualityScore: 95,
    regions: ["us-east", "eu-west"],
    zeroDataRetention: true,
    supportsStreaming: true,
  },
  {
    modelId: "gemini-2.5-flash",
    provider: "google",
    costPer1kTokensUsd: 0.0005,
    p99LatencyMs: 360,
    qualityScore: 82,
    regions: ["us-east", "eu-west", "ap-south"],
    zeroDataRetention: true,
    supportsStreaming: true,
  },
  {
    modelId: "azure-gpt-4o-eu",
    provider: "azure_openai",
    costPer1kTokensUsd: 0.0075,
    p99LatencyMs: 880,
    qualityScore: 92,
    regions: ["eu-west"],
    zeroDataRetention: true,
    supportsStreaming: true,
  },
  {
    modelId: "local-llama-3.3-70b",
    provider: "local_vllm",
    costPer1kTokensUsd: 0.0002,
    p99LatencyMs: 280,
    qualityScore: 76,
    regions: ["us-east", "eu-west", "ap-south"],
    zeroDataRetention: true,
    supportsStreaming: true,
  },
  {
    modelId: "legacy-non-zdr-model",
    provider: "openai",
    costPer1kTokensUsd: 0.0003,
    p99LatencyMs: 300,
    qualityScore: 79,
    regions: ["us-east"],
    zeroDataRetention: false,
    supportsStreaming: true,
  },
];

const defaultResilience = new TenantResilienceController();

function getDeps(overrides?: F10HandlerDeps) {
  return {
    repo: overrides?.repo ?? new PrismaAiRoutingTraceRepository(),
    usageLedger: overrides?.usageLedger ?? new PrismaUsageLedgerRepository(),
    authDeps: overrides?.authDeps,
    resilience: overrides?.resilience ?? defaultResilience,
    hmacKey: overrides?.hmacKey,
  };
}

/**
 * Deterministic Luhn check for payment card PAN validation.
 */
export function isValidLuhn(digitsOnly: string): boolean {
  if (!/^\d{13,19}$/.test(digitsOnly)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digitsOnly.length - 1; i >= 0; i -= 1) {
    let digit = Number(digitsOnly[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function redactField(
  text: string,
  field: "prompt" | "systemPrompt",
  salt: string,
  findings: DlpRedactionFinding[],
): string {
  const makeReplacement = (category: DlpFindingCategory, rawMatch: string): string => {
    const fingerprint = sha256Hex(`${salt}:${category}:${rawMatch}`);
    const replacementToken = `[REDACTED:${category}:${fingerprint.slice(0, 10)}]`;
    findings.push({
      category,
      field,
      sha256Fingerprint: fingerprint,
      replacementToken,
    });
    return replacementToken;
  };

  let sanitized = text;

  // 1. Private key blocks and standalone private key headers
  sanitized = sanitized.replace(
    /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    (match) => makeReplacement("PRIVATE_KEY_HEADER", match),
  );
  sanitized = sanitized.replace(
    /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    (match) => makeReplacement("PRIVATE_KEY_HEADER", match),
  );

  // 2. AWS access key IDs
  sanitized = sanitized.replace(/\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g, (match) =>
    makeReplacement("AWS_ACCESS_KEY", match),
  );

  // 3. Bearer authorization tokens
  sanitized = sanitized.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*\b/g, (match) =>
    makeReplacement("BEARER_TOKEN", match),
  );

  // 4. API tokens (OpenAI, Stripe, GitHub, Google API keys)
  sanitized = sanitized.replace(
    /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{20,})\b/g,
    (match) => makeReplacement("API_TOKEN", match),
  );

  // 5. US Social Security Numbers
  sanitized = sanitized.replace(
    /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
    (match) => makeReplacement("US_SSN", match),
  );

  // 6. Credit card PANs validated via Luhn algorithm
  sanitized = sanitized.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, (match) => {
    const digits = match.replace(/[ -]/g, "");
    if (!isValidLuhn(digits)) return match;
    return makeReplacement("CREDIT_CARD_PAN", digits);
  });

  // 7. Email addresses
  sanitized = sanitized.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, (match) =>
    makeReplacement("EMAIL_ADDRESS", match),
  );

  return sanitized;
}

/**
 * Deterministic DLP scanner & redactor detecting PII and secrets BEFORE model routing.
 * Never returns or persists raw secret values in findings.
 */
export function scanAndRedactDlp(
  prompt: string,
  systemPrompt: string | undefined,
  policy: DlpPolicy,
): DlpScanResult {
  if (!policy.enabled) {
    return {
      sanitizedPrompt: prompt,
      sanitizedSystemPrompt: systemPrompt,
      dlpRedactionsCount: 0,
      findings: [],
      blockedByPolicy: false,
    };
  }

  const findings: DlpRedactionFinding[] = [];
  const sanitizedPrompt = redactField(prompt, "prompt", policy.redactionSalt, findings);
  const sanitizedSystemPrompt =
    systemPrompt !== undefined
      ? redactField(systemPrompt, "systemPrompt", policy.redactionSalt, findings)
      : undefined;

  return {
    sanitizedPrompt,
    sanitizedSystemPrompt,
    dlpRedactionsCount: findings.length,
    findings,
    blockedByPolicy: policy.blockOnSecrets && findings.length > 0,
  };
}

function dominates(a: CandidateModel, b: CandidateModel): boolean {
  const noWorse =
    a.costPer1kTokensUsd <= b.costPer1kTokensUsd &&
    a.p99LatencyMs <= b.p99LatencyMs &&
    a.qualityScore >= b.qualityScore;
  const strictlyBetter =
    a.costPer1kTokensUsd < b.costPer1kTokensUsd ||
    a.p99LatencyMs < b.p99LatencyMs ||
    a.qualityScore > b.qualityScore;
  return noWorse && strictlyBetter;
}

/**
 * Computes the non-dominated Pareto frontier over (cost ASC, p99Latency ASC, quality DESC).
 */
export function computeParetoFrontier(candidates: readonly CandidateModel[]): CandidateModel[] {
  return candidates.filter(
    (candidate) => !candidates.some((other) => other !== candidate && dominates(other, candidate)),
  );
}

function rankCandidates(
  models: readonly CandidateModel[],
  objective: RoutingConstraints["optimizationObjective"],
  degraded: boolean,
): CandidateModel[] {
  if (models.length <= 1) return [...models];

  if (degraded || objective === "lowest_latency") {
    return [...models].sort(
      (a, b) =>
        a.p99LatencyMs - b.p99LatencyMs ||
        b.qualityScore - a.qualityScore ||
        a.costPer1kTokensUsd - b.costPer1kTokensUsd ||
        a.modelId.localeCompare(b.modelId),
    );
  }

  if (objective === "lowest_cost") {
    return [...models].sort(
      (a, b) =>
        a.costPer1kTokensUsd - b.costPer1kTokensUsd ||
        b.qualityScore - a.qualityScore ||
        a.p99LatencyMs - b.p99LatencyMs ||
        a.modelId.localeCompare(b.modelId),
    );
  }

  if (objective === "highest_quality") {
    return [...models].sort(
      (a, b) =>
        b.qualityScore - a.qualityScore ||
        a.costPer1kTokensUsd - b.costPer1kTokensUsd ||
        a.p99LatencyMs - b.p99LatencyMs ||
        a.modelId.localeCompare(b.modelId),
    );
  }

  // Balanced multi-objective score normalized over the candidate set
  const costs = models.map((m) => m.costPer1kTokensUsd);
  const latencies = models.map((m) => m.p99LatencyMs);
  const qualities = models.map((m) => m.qualityScore);
  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);
  const minLat = Math.min(...latencies);
  const maxLat = Math.max(...latencies);
  const minQual = Math.min(...qualities);
  const maxQual = Math.max(...qualities);

  const scoreOf = (m: CandidateModel): number => {
    const normCost = maxCost === minCost ? 1 : 1 - (m.costPer1kTokensUsd - minCost) / (maxCost - minCost);
    const normLat = maxLat === minLat ? 1 : 1 - (m.p99LatencyMs - minLat) / (maxLat - minLat);
    const normQual = maxQual === minQual ? 1 : (m.qualityScore - minQual) / (maxQual - minQual);
    return 0.35 * normQual + 0.35 * normCost + 0.3 * normLat;
  };

  return [...models].sort(
    (a, b) => scoreOf(b) - scoreOf(a) || a.modelId.localeCompare(b.modelId),
  );
}

/**
 * Core deterministic R38 Unified AI Router & DLP Guardrails engine (`OWN-04`).
 * Runs DLP redaction strictly BEFORE routing, then computes the Pareto frontier
 * and deterministic fallback chain in < 10ms.
 */
export function runAiRouterWithDlp(
  input: CreateAiRouterDlpInput,
  degraded: boolean,
):
  | { ok: true; result: AiRouterDlpResult; sanitizedPayload: CreateAiRouterDlpInput }
  | { ok: false; code: "NO_ELIGIBLE_MODELS"; message: string; rejectedModelsCount: number } {
  const start = performance.now();

  // Stage 1: Deterministic DLP scan & redaction BEFORE routing
  const dlp = scanAndRedactDlp(input.prompt, input.systemPrompt, input.dlpPolicy);

  // Stage 2: Filter candidate models by cost, latency, quality, residency & zero-retention constraints
  const catalog = input.candidateModels ?? DEFAULT_AI_ROUTER_CATALOG;
  const eligible = catalog.filter((m) => {
    if (m.costPer1kTokensUsd > input.constraints.maxCostPer1kTokensUsd) return false;
    if (m.p99LatencyMs > input.constraints.maxP99LatencyMs) return false;
    if (m.qualityScore < input.constraints.minQualityScore) return false;
    if (input.constraints.requiredRegion && !m.regions.includes(input.constraints.requiredRegion)) {
      return false;
    }
    if (input.constraints.requireZeroDataRetention && !m.zeroDataRetention) return false;
    return true;
  });

  if (eligible.length === 0) {
    return {
      ok: false,
      code: "NO_ELIGIBLE_MODELS",
      message: "No candidate models satisfy the cost, latency, quality, and residency constraints.",
      rejectedModelsCount: catalog.length,
    };
  }

  // Stage 3: Pareto frontier & deterministic ranking + fallback chain
  const frontier = computeParetoFrontier(eligible);
  const rankedFrontier = rankCandidates(frontier, input.constraints.optimizationObjective, degraded);
  const frontierIds = new Set(rankedFrontier.map((m) => m.modelId));
  const nonFrontierRanked = rankCandidates(
    eligible.filter((m) => !frontierIds.has(m.modelId)),
    input.constraints.optimizationObjective,
    degraded,
  );

  const selected = rankedFrontier[0];
  const fallbackChain = [
    ...rankedFrontier.slice(1).map((m) => m.modelId),
    ...nonFrontierRanked.map((m) => m.modelId),
  ];

  const estimatedCostUsd =
    Math.round(selected.costPer1kTokensUsd * (input.estimatedTokens / 1000) * 1_000_000) /
    1_000_000;

  const sanitizedPayload: CreateAiRouterDlpInput = {
    ...input,
    prompt: dlp.sanitizedPrompt,
    ...(dlp.sanitizedSystemPrompt !== undefined
      ? { systemPrompt: dlp.sanitizedSystemPrompt }
      : {}),
  };

  return {
    ok: true,
    sanitizedPayload,
    result: {
      contractVersion: F10_CONTRACT_ID,
      selectedModel: selected.modelId,
      selectedProvider: selected.provider,
      estimatedCostUsd,
      selectedP99LatencyMs: selected.p99LatencyMs,
      selectedQualityScore: selected.qualityScore,
      paretoFrontier: rankedFrontier.map((m) => m.modelId),
      fallbackChain,
      rejectedModelsCount: catalog.length - eligible.length,
      dlpRedactionsCount: dlp.dlpRedactionsCount,
      dlpFindings: dlp.findings,
      sanitizedPrompt: dlp.sanitizedPrompt,
      ...(dlp.sanitizedSystemPrompt !== undefined
        ? { sanitizedSystemPrompt: dlp.sanitizedSystemPrompt }
        : {}),
      blockedByDlpPolicy: dlp.blockedByPolicy,
      routerOverheadMs: measureLatencyMs(start),
      degradedFallbackUsed: degraded,
    },
  };
}

export async function handleF10List(request: NextRequest, overrides?: F10HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? limitParam : 50;
  const rows = await deps.repo.list(auth.principal.tenantId, limit);
  const usageTotal = await deps.usageLedger.sumUsage(auth.principal.tenantId, F10_FEATURE_CODE);
  return jsonNoStore({
    feature: F10_FEATURE_CODE,
    contractVersion: F10_CONTRACT_ID,
    tenantId: auth.principal.tenantId,
    degraded: deps.resilience.isDegraded(auth.principal.tenantId),
    usageUnitsTotal: usageTotal,
    items: rows,
  });
}

export async function handleF10Create(request: NextRequest, overrides?: F10HandlerDeps) {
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

  const parsed = CreateAiRouterDlpSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const payloadHash = computePayloadHash(parsed.data);
  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() || `auto-${payloadHash.slice(0, 24)}`;

  const existing = await deps.repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "RESOURCE_DELETED",
            message:
              "AI routing trace for this Idempotency-Key was soft-deleted and cannot be resurrected.",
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
        feature: F10_FEATURE_CODE,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F10_EVENT_TYPE, F10_SOURCE, existing.id, existing.resultJson),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runAiRouterWithDlp(parsed.data, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: computed.code,
          message: computed.message,
          rejectedModelsCount: computed.rejectedModelsCount,
        },
      },
      422,
    );
  }

  const status = computed.result.blockedByDlpPolicy
    ? "DLP_BLOCKED"
    : degraded
      ? "DEGRADED_ROUTED"
      : "ROUTED";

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
    selectedModel: computed.result.selectedModel,
    dlpRedactionsCount: computed.result.dlpRedactionsCount,
    payloadJson: computed.sanitizedPayload as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await deps.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F10_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, Math.ceil(parsed.data.estimatedTokens / 1000)),
  });

  return jsonNoStore(
    {
      feature: F10_FEATURE_CODE,
      replayed: false,
      record: created,
      event: buildCloudEvent(F10_EVENT_TYPE, F10_SOURCE, created.id, computed.result),
    },
    201,
  );
}

export async function handleF10Get(
  request: NextRequest,
  id: string,
  overrides?: F10HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "AI routing trace not found." } },
      404,
    );
  }
  return jsonNoStore({ feature: F10_FEATURE_CODE, record: row });
}

export async function handleF10Patch(
  request: NextRequest,
  id: string,
  overrides?: F10HandlerDeps,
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

  const parsed = UpdateAiRouterDlpSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const existing = await deps.repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "AI routing trace not found." } },
      404,
    );
  }

  const prevPayload = existing.payloadJson as CreateAiRouterDlpInput;
  const merged: CreateAiRouterDlpInput = {
    contractVersion: F10_CONTRACT_ID,
    prompt: parsed.data.prompt ?? prevPayload.prompt,
    systemPrompt: parsed.data.systemPrompt ?? prevPayload.systemPrompt,
    estimatedTokens: parsed.data.estimatedTokens ?? prevPayload.estimatedTokens,
    constraints: parsed.data.constraints ?? prevPayload.constraints,
    dlpPolicy: parsed.data.dlpPolicy ?? prevPayload.dlpPolicy,
    candidateModels: parsed.data.candidateModels ?? prevPayload.candidateModels,
  };

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = runAiRouterWithDlp(merged, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: computed.code,
          message: computed.message,
          rejectedModelsCount: computed.rejectedModelsCount,
        },
      },
      422,
    );
  }

  const payloadHash = computePayloadHash(merged);
  const status = computed.result.blockedByDlpPolicy
    ? "DLP_BLOCKED"
    : degraded
      ? "DEGRADED_ROUTED"
      : "ROUTED";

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
    selectedModel: computed.result.selectedModel,
    dlpRedactionsCount: computed.result.dlpRedactionsCount,
    payloadJson: computed.sanitizedPayload as unknown as Prisma.InputJsonValue,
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
    feature: F10_FEATURE_CODE,
    record: updated,
    event: buildCloudEvent(F10_EVENT_TYPE, F10_SOURCE, updated.id, computed.result),
  });
}

export async function handleF10Delete(
  request: NextRequest,
  id: string,
  overrides?: F10HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "AI routing trace not found or already deleted." } },
      404,
    );
  }

  return jsonNoStore({
    feature: F10_FEATURE_CODE,
    deleted: true,
    id,
    usageRefunded: false,
  });
}

export async function handleF10Stream(
  request: NextRequest,
  id: string,
  overrides?: F10HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "AI routing trace not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F10_EVENT_TYPE, F10_SOURCE, row.id, {
      stage: "DLP_GUARDRAILS_VERIFIED",
      version: row.version,
      selectedModel: row.selectedModel,
      dlpRedactionsCount: row.dlpRedactionsCount,
      auditChecksum: row.auditChecksum,
    }),
    buildCloudEvent(F10_EVENT_TYPE, F10_SOURCE, row.id, {
      stage: row.status,
      result: row.resultJson,
    }),
  ];
  return createSseResponse(events);
}
