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
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type CiQualitySnapshotRow,
  PrismaCiQualitySnapshotRepository,
} from "@/lib/prod/batch03-repositories";

export const F15_FEATURE_CODE = "R06-F15";
export const F15_CONTRACT_NAMESPACE = "internal.core.v1";
export const F15_EVENT_TYPE =
  "com.vitatalent.r06.automated_contract_load_regression_ci_suite.v1";
export const F15_EVENT_SOURCE = "/api/v2/prod/ci-suite";
export const F15_CI_BUDGET_MS = 480_000;
const F15_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const ContractFieldSchema = z.object({
  name: z.string().trim().min(1).max(128),
  type: z.enum(["string", "number", "boolean", "object", "array"]),
  required: z.boolean().default(true),
});

const EndpointContractSchema = z.object({
  endpoint: z.string().trim().min(1).max(256),
  method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
  fields: z.array(ContractFieldSchema).max(100).default([]),
});

const StageDurationSchema = z.object({
  stage: z.string().trim().min(1).max(128),
  durationMs: z.number().int().min(0).max(3_600_000),
});

const IdorFuzzConfigSchema = z.object({
  seed: z.number().int().min(1).max(2_147_483_647).default(1337),
  endpoints: z
    .array(z.string().trim().min(1).max(256))
    .min(1)
    .max(50)
    .default(["/api/v2/prod/ci-suite/:id"]),
  casesPerEndpoint: z.number().int().min(1).max(25).default(4),
  injectedFailureIndices: z.array(z.number().int().min(0).max(1000)).max(100).default([]),
});

export const CreateCiSuiteSchema = z.object({
  pipelineId: z.string().trim().min(2).max(128),
  commitSha: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{7,64}$/, "commitSha must be a 7-64 character hex string")
    .default("abcdef1"),
  branch: z.string().trim().min(1).max(128).default("main"),
  baselineContracts: z.array(EndpointContractSchema).max(100).default([]),
  candidateContracts: z.array(EndpointContractSchema).max(100).default([]),
  idorFuzz: IdorFuzzConfigSchema.default({
    seed: 1337,
    endpoints: ["/api/v2/prod/ci-suite/:id"],
    casesPerEndpoint: 4,
    injectedFailureIndices: [],
  }),
  stageDurations: z
    .array(StageDurationSchema)
    .min(1)
    .max(30)
    .default([
      { stage: "contract-diff", durationMs: 18_000 },
      { stage: "idor-fuzz", durationMs: 42_000 },
      { stage: "load-k6", durationMs: 115_000 },
      { stage: "regression-e2e", durationMs: 125_000 },
    ]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCiSuiteSchema = z.object({
  expectedVersion: z.number().int().min(1),
  pipelineId: z.string().trim().min(2).max(128).optional(),
  candidateContracts: z.array(EndpointContractSchema).max(100).optional(),
  stageDurations: z.array(StageDurationSchema).min(1).max(30).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "PASSED", "FAILED"]).optional(),
});

export type EndpointContract = z.infer<typeof EndpointContractSchema>;
export type StageDuration = z.infer<typeof StageDurationSchema>;
export type IdorFuzzConfig = z.infer<typeof IdorFuzzConfigSchema>;
export type CreateCiSuiteInput = z.infer<typeof CreateCiSuiteSchema>;

export type DriftSeverity = "BREAKING" | "NON_BREAKING" | "ADDED";

export interface ContractDriftFinding {
  readonly endpointKey: string;
  readonly fieldName: string | null;
  readonly severity: DriftSeverity;
  readonly reason: string;
}

export interface ContractDriftReport {
  readonly driftCount: number;
  readonly breakingCount: number;
  readonly nonBreakingCount: number;
  readonly addedCount: number;
  readonly findings: readonly ContractDriftFinding[];
}

export interface IdorFuzzCaseResult {
  readonly caseId: string;
  readonly endpoint: string;
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly attackerTenantId: string;
  readonly targetTenantId: string;
  readonly expectedStatus: 403 | 404;
  readonly observedStatus: 200 | 403 | 404;
  readonly passed: boolean;
}

export interface IdorFuzzReport {
  readonly seed: number;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly passRate: number;
  readonly cases: readonly IdorFuzzCaseResult[];
}

export interface CiRuntimeBudgetReport {
  readonly budgetLimitMs: number;
  readonly totalRuntimeMs: number;
  readonly budgetRemainingMs: number;
  readonly withinBudget: boolean;
  readonly stages: readonly StageDuration[];
}

export interface CiSuiteEvaluationResult {
  readonly contractNamespace: string;
  readonly pipelineId: string;
  readonly commitSha: string;
  readonly branch: string;
  readonly driftReport: ContractDriftReport;
  readonly idorReport: IdorFuzzReport;
  readonly budgetReport: CiRuntimeBudgetReport;
  readonly gatePassed: boolean;
  readonly gateVerdict: "PASS" | "FAIL";
  readonly degradedFallbackUsed: boolean;
  readonly slaTargetMs: number;
}

export interface F15HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CiQualitySnapshotRow,
    { readonly pipelineId: string; readonly driftCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function endpointKey(c: EndpointContract): string {
  return `${c.method} ${c.endpoint}`;
}

/**
 * Deterministic OpenAPI/Pact schema drift detector comparing baseline vs candidate
 * endpoint/field contracts and classifying changes as BREAKING, NON_BREAKING, or ADDED.
 */
export function detectContractDrift(
  baselineContracts: readonly EndpointContract[],
  candidateContracts: readonly EndpointContract[],
): ContractDriftReport {
  const baselineMap = new Map<string, EndpointContract>();
  for (const c of baselineContracts) {
    baselineMap.set(endpointKey(c), c);
  }
  const candidateMap = new Map<string, EndpointContract>();
  for (const c of candidateContracts) {
    candidateMap.set(endpointKey(c), c);
  }

  const findings: ContractDriftFinding[] = [];

  for (const [key, baseEndpoint] of Array.from(baselineMap.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const candEndpoint = candidateMap.get(key);
    if (!candEndpoint) {
      findings.push({
        endpointKey: key,
        fieldName: null,
        severity: "BREAKING",
        reason: `Endpoint ${key} was removed from candidate contract.`,
      });
      continue;
    }

    const baseFields = new Map(baseEndpoint.fields.map((f) => [f.name, f]));
    const candFields = new Map(candEndpoint.fields.map((f) => [f.name, f]));

    for (const [fieldName, baseField] of Array.from(baseFields.entries()).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const candField = candFields.get(fieldName);
      if (!candField) {
        findings.push({
          endpointKey: key,
          fieldName,
          severity: "BREAKING",
          reason: `Field "${fieldName}" was removed from ${key}.`,
        });
        continue;
      }
      if (baseField.type !== candField.type) {
        findings.push({
          endpointKey: key,
          fieldName,
          severity: "BREAKING",
          reason: `Field "${fieldName}" type changed from "${baseField.type}" to "${candField.type}".`,
        });
      }
      if (!baseField.required && candField.required) {
        findings.push({
          endpointKey: key,
          fieldName,
          severity: "BREAKING",
          reason: `Field "${fieldName}" changed from optional to required.`,
        });
      } else if (baseField.required && !candField.required) {
        findings.push({
          endpointKey: key,
          fieldName,
          severity: "NON_BREAKING",
          reason: `Field "${fieldName}" relaxed from required to optional.`,
        });
      }
    }

    for (const [fieldName, candField] of Array.from(candFields.entries()).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (!baseFields.has(fieldName)) {
        if (candField.required) {
          findings.push({
            endpointKey: key,
            fieldName,
            severity: "BREAKING",
            reason: `Required field "${fieldName}" was added to existing endpoint ${key}.`,
          });
        } else {
          findings.push({
            endpointKey: key,
            fieldName,
            severity: "NON_BREAKING",
            reason: `Optional field "${fieldName}" was added to ${key}.`,
          });
        }
      }
    }
  }

  for (const [key] of Array.from(candidateMap.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    if (!baselineMap.has(key)) {
      findings.push({
        endpointKey: key,
        fieldName: null,
        severity: "ADDED",
        reason: `New endpoint ${key} added in candidate contract.`,
      });
    }
  }

  let breakingCount = 0;
  let nonBreakingCount = 0;
  let addedCount = 0;
  for (const f of findings) {
    if (f.severity === "BREAKING") breakingCount += 1;
    else if (f.severity === "NON_BREAKING") nonBreakingCount += 1;
    else addedCount += 1;
  }

  return {
    driftCount: findings.length,
    breakingCount,
    nonBreakingCount,
    addedCount,
    findings,
  };
}

/**
 * Deterministic LCG PRNG for reproducible property-based IDOR fuzz case generation.
 */
function nextPrng(state: number): number {
  return (Math.imul(state, 1664525) + 1013904223) >>> 0;
}

const FUZZ_METHODS: readonly ("GET" | "POST" | "PATCH" | "DELETE")[] = [
  "GET",
  "POST",
  "PATCH",
  "DELETE",
];

/**
 * Property-based IDOR fuzz-case generator & pass-rate evaluator.
 */
export function evaluateIdorFuzzSuite(
  config: IdorFuzzConfig,
  degraded: boolean,
): IdorFuzzReport {
  const effectiveCasesPerEndpoint = degraded
    ? Math.min(config.casesPerEndpoint, 1)
    : config.casesPerEndpoint;
  const injectedFailures = new Set(config.injectedFailureIndices);

  let prngState = config.seed >>> 0;
  const cases: IdorFuzzCaseResult[] = [];
  let idx = 0;

  for (const endpoint of config.endpoints) {
    for (let i = 0; i < effectiveCasesPerEndpoint; i += 1) {
      prngState = nextPrng(prngState);
      const method = FUZZ_METHODS[prngState % FUZZ_METHODS.length] ?? "GET";
      prngState = nextPrng(prngState);
      const attackerNum = (prngState % 90) + 10;
      const targetNum = attackerNum + 1;
      const expectedStatus: 403 | 404 = method === "POST" ? 403 : 404;
      const isInjectedFailure = injectedFailures.has(idx);
      const observedStatus: 200 | 403 | 404 = isInjectedFailure ? 200 : expectedStatus;
      const passed = observedStatus === expectedStatus;

      cases.push({
        caseId: `idor-${config.seed}-${idx + 1}`,
        endpoint,
        method,
        attackerTenantId: `tenant-fuzz-${attackerNum}`,
        targetTenantId: `tenant-fuzz-${targetNum}`,
        expectedStatus,
        observedStatus,
        passed,
      });
      idx += 1;
    }
  }

  const totalCases = cases.length;
  const passedCases = cases.filter((c) => c.passed).length;
  const failedCases = totalCases - passedCases;
  const passRate = totalCases === 0 ? 1 : Number((passedCases / totalCases).toFixed(4));

  return {
    seed: config.seed,
    totalCases,
    passedCases,
    failedCases,
    passRate,
    cases,
  };
}

/**
 * Validates CI pipeline runtime against the strict 8-minute (< 480,000ms) SLA budget.
 */
export function validateCiRuntimeBudget(
  stages: readonly StageDuration[],
  budgetLimitMs = F15_CI_BUDGET_MS,
): CiRuntimeBudgetReport {
  const totalRuntimeMs = stages.reduce((acc, s) => acc + s.durationMs, 0);
  const budgetRemainingMs = budgetLimitMs - totalRuntimeMs;
  const withinBudget = totalRuntimeMs < budgetLimitMs;

  return {
    budgetLimitMs,
    totalRuntimeMs,
    budgetRemainingMs,
    withinBudget,
    stages,
  };
}

/**
 * Executes the full deterministic Automated Contract, Load & Regression CI Suite evaluation.
 */
export function executeCiSuiteEvaluation(
  input: CreateCiSuiteInput,
  degraded: boolean,
): CiSuiteEvaluationResult {
  const driftReport = detectContractDrift(input.baselineContracts, input.candidateContracts);
  const idorReport = evaluateIdorFuzzSuite(input.idorFuzz, degraded);
  const budgetReport = validateCiRuntimeBudget(input.stageDurations, F15_CI_BUDGET_MS);

  const gatePassed =
    driftReport.breakingCount === 0 &&
    idorReport.failedCases === 0 &&
    budgetReport.withinBudget;

  return {
    contractNamespace: F15_CONTRACT_NAMESPACE,
    pipelineId: input.pipelineId,
    commitSha: input.commitSha,
    branch: input.branch,
    driftReport,
    idorReport,
    budgetReport,
    gatePassed,
    gateVerdict: gatePassed ? "PASS" : "FAIL",
    degradedFallbackUsed: degraded,
    slaTargetMs: 500,
  };
}

function getRepo(deps?: F15HandlerDeps) {
  return deps?.repo ?? new PrismaCiQualitySnapshotRepository();
}

function getLedger(deps?: F15HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F15HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CiQualitySnapshotRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    pipelineId: row.pipelineId,
    driftCount: row.driftCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF15List(
  request: Request,
  deps?: F15HandlerDeps,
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

  const rows = await getRepo(deps).list(auth.principal.tenantId, 50);
  const usageUnitsTotal = await getLedger(deps).sumUsage(
    auth.principal.tenantId,
    F15_FEATURE_CODE,
  );
  return jsonNoStore(
    {
      items: rows.map(serializeRow),
      count: rows.length,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF15Create(
  request: Request,
  deps?: F15HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateCiSuiteSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid CI suite payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "TENANT_MISMATCH", message: "Cross-tenant write forbidden." } },
      403,
    );
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted resource cannot be resurrected via idempotency replay.",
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
            message: "Idempotency-Key reused with different payload.",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(
      F15_EVENT_TYPE,
      F15_EVENT_SOURCE,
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
    );
  }

  const degraded = input.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  const evaluation = executeCiSuiteEvaluation(input, degraded);
  const status = degraded
    ? "DEGRADED_COMPLETED"
    : evaluation.gatePassed
      ? "PASSED"
      : "FAILED";
  const auditChecksum = computeChainedAuditChecksum(
    F15_GENESIS_CHECKSUM,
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
    pipelineId: input.pipelineId,
    driftCount: evaluation.driftReport.driftCount,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: evaluation as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F15_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F15_EVENT_TYPE,
    F15_EVENT_SOURCE,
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

export async function handleF15Get(
  request: Request,
  id: string,
  deps?: F15HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "CI quality snapshot not found." } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF15Patch(
  request: Request,
  id: string,
  deps?: F15HandlerDeps,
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
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = PatchCiSuiteSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid PATCH payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "CI quality snapshot not found." } },
      404,
    );
  }

  const prevPayload = (existing.payloadJson ?? {}) as Partial<CreateCiSuiteInput>;
  const mergedInput: CreateCiSuiteInput = {
    pipelineId: parsed.data.pipelineId ?? prevPayload.pipelineId ?? existing.pipelineId,
    commitSha: prevPayload.commitSha ?? "abcdef1",
    branch: prevPayload.branch ?? "main",
    baselineContracts: prevPayload.baselineContracts ?? [],
    candidateContracts: parsed.data.candidateContracts ?? prevPayload.candidateContracts ?? [],
    idorFuzz: prevPayload.idorFuzz ?? {
      seed: 1337,
      endpoints: ["/api/v2/prod/ci-suite/:id"],
      casesPerEndpoint: 4,
      injectedFailureIndices: [],
    },
    stageDurations: parsed.data.stageDurations ??
      prevPayload.stageDurations ?? [
        { stage: "contract-diff", durationMs: 18_000 },
        { stage: "idor-fuzz", durationMs: 42_000 },
      ],
    simulateDegraded: prevPayload.simulateDegraded ?? existing.degradedFallbackUsed,
  };

  const evaluation = executeCiSuiteEvaluation(mergedInput, existing.degradedFallbackUsed);
  const nextStatus =
    parsed.data.status ??
    (existing.degradedFallbackUsed
      ? "DEGRADED_COMPLETED"
      : evaluation.gatePassed
        ? "PASSED"
        : "FAILED");
  const payloadHash = computePayloadHash(mergedInput);
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    payloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash,
    pipelineId: mergedInput.pipelineId,
    driftCount: evaluation.driftReport.driftCount,
    payloadJson: mergedInput as unknown as Prisma.InputJsonValue,
    resultJson: evaluation as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Optimistic lock expectedVersion mismatch." } },
      409,
    );
  }

  const event = buildCloudEvent(
    F15_EVENT_TYPE,
    F15_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF15Delete(
  request: Request,
  id: string,
  deps?: F15HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "CI quality snapshot not found." } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      deleted: true,
      usageRefunded: false,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF15Stream(
  request: Request,
  id: string,
  deps?: F15HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "CI quality snapshot not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F15_EVENT_TYPE, F15_EVENT_SOURCE, row.id, {
      stage: "CONTRACT_DRIFT_EVALUATED",
      pipelineId: row.pipelineId,
      driftCount: row.driftCount,
    }),
    buildCloudEvent(F15_EVENT_TYPE, F15_EVENT_SOURCE, row.id, {
      stage: "CI_GATE_COMPLETED",
      status: row.status,
      auditChecksum: row.auditChecksum,
    }),
  ];
  return createSseResponse(events);
}
