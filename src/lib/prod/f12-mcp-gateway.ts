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
  measureLatencyMs,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type McpToolInvocationRow,
  PrismaMcpToolInvocationRepository,
} from "@/lib/prod/batch03-repositories";

export const F12_FEATURE_CODE = "R06-F12";
export const F12_CONTRACT_ID = "contracts.mcp.gateway.v1";
export const F12_EVENT_TYPE = "com.vitatalent.r06.typed_mcp_server_tool_schema_contract.v1";
export const F12_EVENT_SOURCE = "/api/v2/prod/mcp-gateway";
export const F12_PROXY_OVERHEAD_BUDGET_MS = 8;

const F12_GENESIS_CHECKSUM = "0".repeat(64);
const FORBIDDEN_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export type HitlApprovalStatus =
  | "AUTO_APPROVED"
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "DENIED"
  | "EXPIRED";

export const ToolParamPropertySchema = z.object({
  type: z.enum(["string", "number", "boolean", "object", "array"]),
  required: z.boolean().default(false),
  minLength: z.number().int().min(0).max(10_000).optional(),
  maxLength: z.number().int().min(1).max(100_000).optional(),
});

export const ToolSchemaContractSchema = z.object({
  schemaVersion: z.string().trim().min(1).max(32).default("1.0.0"),
  additionalProperties: z.boolean().default(false),
  properties: z.record(z.string().min(1).max(128), ToolParamPropertySchema).default({}),
});

export const CreateMcpGatewaySchema = z.object({
  toolName: z
    .string()
    .trim()
    .min(2)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/, "toolName must be a valid MCP identifier"),
  serverId: z.string().trim().min(1).max(128).default("mcp-primary"),
  mutating: z.boolean().default(false),
  riskLevel: z.enum(["low", "medium", "high", "critical"]).default("low"),
  requiredScopes: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
  grantedScopes: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  toolSchema: ToolSchemaContractSchema.default({
    schemaVersion: "1.0.0",
    additionalProperties: false,
    properties: {},
  }),
  toolArguments: z.record(z.string(), z.unknown()).default({}),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchMcpGatewaySchema = z.object({
  expectedVersion: z.number().int().min(1),
  approvalStatus: z.enum(["APPROVED", "DENIED", "EXPIRED"]).optional(),
  approvalReason: z.string().trim().min(1).max(500).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "PENDING_APPROVAL", "DENIED", "EXPIRED"]).optional(),
});

export type ToolParamProperty = z.infer<typeof ToolParamPropertySchema>;
export type ToolSchemaContract = z.infer<typeof ToolSchemaContractSchema>;
export type CreateMcpGatewayInput = z.infer<typeof CreateMcpGatewaySchema>;

export interface SchemaValidationResult {
  readonly valid: boolean;
  readonly prototypeKeyBlocked: boolean;
  readonly errors: readonly string[];
}

export interface CapabilityCheckResult {
  readonly authorized: boolean;
  readonly requiredScopes: readonly string[];
  readonly grantedScopes: readonly string[];
  readonly matchedScopes: readonly string[];
  readonly missingScopes: readonly string[];
}

export interface HitlTransitionResult {
  readonly ok: boolean;
  readonly fromStatus: HitlApprovalStatus;
  readonly toStatus: HitlApprovalStatus;
  readonly reason?: string;
}

export interface McpGatewayEvaluationResult {
  readonly contractId: string;
  readonly toolName: string;
  readonly serverId: string;
  readonly schemaVersion: string;
  readonly mutating: boolean;
  readonly riskLevel: "low" | "medium" | "high" | "critical";
  readonly requiresHitlApproval: boolean;
  readonly approvalStatus: HitlApprovalStatus;
  readonly approvalReason: string | null;
  readonly capabilityCheck: CapabilityCheckResult;
  readonly validatedArgumentKeys: readonly string[];
  readonly proxyOverheadMs: number;
  readonly proxyOverheadBudgetMs: number;
  readonly withinProxyOverheadBudget: boolean;
  readonly degradedFallbackUsed: boolean;
  readonly executionMode: "LIVE_PROXY" | "DEGRADED_LOCAL_POLICY";
  readonly slaTargetMs: number;
}

export interface F12HandlerDeps {
  readonly repo?: FeatureStateRepository<
    McpToolInvocationRow,
    { readonly toolName: string; readonly approvalStatus: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Recursively detects prototype pollution keys (`__proto__`, `constructor`, `prototype`)
 * anywhere in an arbitrary JSON-decoded value.
 */
export function findForbiddenPrototypeKey(value: unknown, path = "$"): string | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenPrototypeKey(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(record)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
      return `${path}.${key}`;
    }
    const hit = findForbiddenPrototypeKey(record[key], `${path}.${key}`);
    if (hit) return hit;
  }
  return null;
}

function matchesSchemaType(value: unknown, expectedType: ToolParamProperty["type"]): boolean {
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
  }
}

/**
 * Strict deterministic MCP tool parameter validator:
 * - Blocks prototype pollution keys (`__proto__`, `constructor`, `prototype`) recursively
 * - Enforces required keys, runtime types, string min/max lengths, and unexpected keys
 */
export function validateMcpToolParameters(
  schema: ToolSchemaContract,
  toolArguments: Record<string, unknown>,
): SchemaValidationResult {
  const errors: string[] = [];

  const schemaProtoKey = findForbiddenPrototypeKey(schema.properties, "toolSchema.properties");
  if (schemaProtoKey) {
    return {
      valid: false,
      prototypeKeyBlocked: true,
      errors: [`Forbidden prototype key in schema at ${schemaProtoKey}`],
    };
  }

  const argProtoKey = findForbiddenPrototypeKey(toolArguments, "toolArguments");
  if (argProtoKey) {
    return {
      valid: false,
      prototypeKeyBlocked: true,
      errors: [`Forbidden prototype key in toolArguments at ${argProtoKey}`],
    };
  }

  const definedKeys = Object.keys(schema.properties);
  const definedSet = new Set(definedKeys);

  for (const key of definedKeys) {
    const spec = schema.properties[key];
    if (!spec) continue;
    const hasKey = Object.prototype.hasOwnProperty.call(toolArguments, key);
    const val = hasKey ? toolArguments[key] : undefined;

    if (spec.required && (!hasKey || val === undefined || val === null)) {
      errors.push(`Missing required parameter "${key}".`);
      continue;
    }
    if (!hasKey || val === undefined) {
      continue;
    }
    if (!matchesSchemaType(val, spec.type)) {
      errors.push(`Parameter "${key}" must be of type "${spec.type}".`);
      continue;
    }
    if (spec.type === "string" && typeof val === "string") {
      if (spec.minLength !== undefined && val.length < spec.minLength) {
        errors.push(`Parameter "${key}" length must be >= ${spec.minLength}.`);
      }
      if (spec.maxLength !== undefined && val.length > spec.maxLength) {
        errors.push(`Parameter "${key}" length must be <= ${spec.maxLength}.`);
      }
    }
  }

  if (!schema.additionalProperties) {
    for (const key of Object.keys(toolArguments)) {
      if (!definedSet.has(key)) {
        errors.push(`Unexpected parameter "${key}" is not allowed by tool schema.`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    prototypeKeyBlocked: false,
    errors,
  };
}

export function parseCapabilityScopeHeader(headerValue: string | null): string[] {
  if (!headerValue) return [];
  const scopes = headerValue
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return Array.from(new Set(scopes)).sort();
}

export function evaluateCapabilityScopes(
  requiredScopes: readonly string[],
  headerScopes: readonly string[],
  bodyScopes?: readonly string[],
): CapabilityCheckResult {
  const normalizedRequired = Array.from(new Set(requiredScopes)).sort();

  let effectiveGranted: string[];
  if (headerScopes.length > 0 && bodyScopes !== undefined) {
    const headerSet = new Set(headerScopes);
    effectiveGranted = Array.from(new Set(bodyScopes.filter((s) => headerSet.has(s)))).sort();
  } else if (headerScopes.length > 0) {
    effectiveGranted = Array.from(new Set(headerScopes)).sort();
  } else {
    effectiveGranted = Array.from(new Set(bodyScopes ?? [])).sort();
  }

  const grantedSet = new Set(effectiveGranted);
  const matchedScopes = normalizedRequired.filter((s) => grantedSet.has(s));
  const missingScopes = normalizedRequired.filter((s) => !grantedSet.has(s));

  return {
    authorized: missingScopes.length === 0,
    requiredScopes: normalizedRequired,
    grantedScopes: effectiveGranted,
    matchedScopes,
    missingScopes,
  };
}

export function requiresHitlApproval(input: Pick<CreateMcpGatewayInput, "mutating" | "riskLevel">): boolean {
  return input.mutating || input.riskLevel === "high" || input.riskLevel === "critical";
}

const VALID_HITL_TRANSITIONS: Readonly<Record<HitlApprovalStatus, readonly HitlApprovalStatus[]>> = {
  AUTO_APPROVED: [],
  PENDING_APPROVAL: ["APPROVED", "DENIED", "EXPIRED"],
  APPROVED: [],
  DENIED: [],
  EXPIRED: [],
};

export function transitionHitlApproval(
  fromStatus: HitlApprovalStatus,
  toStatus: HitlApprovalStatus,
): HitlTransitionResult {
  const allowed = VALID_HITL_TRANSITIONS[fromStatus] ?? [];
  if (!allowed.includes(toStatus)) {
    return {
      ok: false,
      fromStatus,
      toStatus,
      reason: `Invalid HITL approval transition from ${fromStatus} to ${toStatus}.`,
    };
  }
  return { ok: true, fromStatus, toStatus };
}

export function evaluateMcpGatewayRequest(
  input: CreateMcpGatewayInput,
  capabilityCheck: CapabilityCheckResult,
  degraded: boolean,
  proxyOverheadMs: number,
): McpGatewayEvaluationResult {
  const needsHitl = requiresHitlApproval(input);
  const approvalStatus: HitlApprovalStatus = needsHitl ? "PENDING_APPROVAL" : "AUTO_APPROVED";

  return {
    contractId: F12_CONTRACT_ID,
    toolName: input.toolName,
    serverId: input.serverId,
    schemaVersion: input.toolSchema.schemaVersion,
    mutating: input.mutating,
    riskLevel: input.riskLevel,
    requiresHitlApproval: needsHitl,
    approvalStatus,
    approvalReason: null,
    capabilityCheck,
    validatedArgumentKeys: Object.keys(input.toolArguments).sort(),
    proxyOverheadMs,
    proxyOverheadBudgetMs: F12_PROXY_OVERHEAD_BUDGET_MS,
    withinProxyOverheadBudget: proxyOverheadMs < F12_PROXY_OVERHEAD_BUDGET_MS,
    degradedFallbackUsed: degraded,
    executionMode: degraded ? "DEGRADED_LOCAL_POLICY" : "LIVE_PROXY",
    slaTargetMs: 500,
  };
}

function getRepo(deps?: F12HandlerDeps) {
  return deps?.repo ?? new PrismaMcpToolInvocationRepository();
}

function getLedger(deps?: F12HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F12HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: McpToolInvocationRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    toolName: row.toolName,
    approvalStatus: row.approvalStatus,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF12List(request: Request, deps?: F12HandlerDeps): Promise<NextResponse> {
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

  const rows = await getRepo(deps).list(auth.principal.tenantId, 50);
  const usageUnitsTotal = await getLedger(deps).sumUsage(auth.principal.tenantId, F12_FEATURE_CODE);
  return jsonNoStore(
    {
      contractId: F12_CONTRACT_ID,
      items: rows.map(serializeRow),
      count: rows.length,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF12Create(request: Request, deps?: F12HandlerDeps): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }

  const proxyStartMs = performance.now();
  const rawProtoHit = findForbiddenPrototypeKey(body, "$");
  if (rawProtoHit) {
    return jsonNoStore(
      {
        error: {
          code: "PROTOTYPE_POLLUTION_BLOCKED",
          message: `Forbidden prototype key rejected at ${rawProtoHit}.`,
        },
      },
      400,
    );
  }

  const parsed = CreateMcpGatewaySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid MCP gateway invocation payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore({ error: { code: "TENANT_MISMATCH", message: "Cross-tenant write forbidden." } }, 403);
  }

  const schemaCheck = validateMcpToolParameters(input.toolSchema, input.toolArguments);
  if (!schemaCheck.valid) {
    return jsonNoStore(
      {
        error: {
          code: schemaCheck.prototypeKeyBlocked ? "PROTOTYPE_POLLUTION_BLOCKED" : "TOOL_SCHEMA_VIOLATION",
          message: schemaCheck.errors[0] ?? "Tool arguments failed schema validation.",
          details: schemaCheck.errors,
        },
      },
      400,
    );
  }

  const headerScopes = parseCapabilityScopeHeader(request.headers.get("x-capability-scope"));
  const capabilityCheck = evaluateCapabilityScopes(
    input.requiredScopes,
    headerScopes,
    input.grantedScopes,
  );
  if (!capabilityCheck.authorized) {
    return jsonNoStore(
      {
        error: {
          code: "CAPABILITY_SCOPE_DENIED",
          message: `Missing required capability scopes: ${capabilityCheck.missingScopes.join(", ")}.`,
          missingScopes: capabilityCheck.missingScopes,
        },
      },
      403,
    );
  }

  const proxyOverheadMs = measureLatencyMs(proxyStartMs);
  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash({
    ...input,
    effectiveGrantedScopes: capabilityCheck.grantedScopes,
  });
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
    const event = buildCloudEvent(F12_EVENT_TYPE, F12_EVENT_SOURCE, existing.id, serializeRow(existing));
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: measureLatencyMs(startMs),
      },
      200,
    );
  }

  const degraded = input.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  const evaluation = evaluateMcpGatewayRequest(input, capabilityCheck, degraded, proxyOverheadMs);
  const status = evaluation.requiresHitlApproval
    ? "PENDING_APPROVAL"
    : degraded
      ? "DEGRADED_COMPLETED"
      : "COMPLETED";

  const auditChecksum = computeChainedAuditChecksum(
    F12_GENESIS_CHECKSUM,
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
    toolName: input.toolName,
    approvalStatus: evaluation.approvalStatus,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: evaluation as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F12_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F12_EVENT_TYPE, F12_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF12Get(
  request: Request,
  id: string,
  deps?: F12HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "MCP tool invocation not found." } }, 404);
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF12Patch(
  request: Request,
  id: string,
  deps?: F12HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }

  const rawProtoHit = findForbiddenPrototypeKey(body, "$");
  if (rawProtoHit) {
    return jsonNoStore(
      {
        error: {
          code: "PROTOTYPE_POLLUTION_BLOCKED",
          message: `Forbidden prototype key rejected at ${rawProtoHit}.`,
        },
      },
      400,
    );
  }

  const parsed = PatchMcpGatewaySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Invalid PATCH payload.", issues: parsed.error.issues } },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "MCP tool invocation not found." } }, 404);
  }

  let nextApprovalStatus = existing.approvalStatus as HitlApprovalStatus;
  let nextStatus = parsed.data.status ?? existing.status;

  if (parsed.data.approvalStatus !== undefined) {
    const transition = transitionHitlApproval(nextApprovalStatus, parsed.data.approvalStatus);
    if (!transition.ok) {
      return jsonNoStore(
        { error: { code: "INVALID_APPROVAL_TRANSITION", message: transition.reason } },
        409,
      );
    }
    nextApprovalStatus = transition.toStatus;
    if (parsed.data.status === undefined) {
      nextStatus =
        nextApprovalStatus === "APPROVED"
          ? existing.degradedFallbackUsed
            ? "DEGRADED_COMPLETED"
            : "COMPLETED"
          : nextApprovalStatus;
    }
  }

  const prevResult = (existing.resultJson ?? {}) as Partial<McpGatewayEvaluationResult>;
  const updatedResult: McpGatewayEvaluationResult = {
    contractId: prevResult.contractId ?? F12_CONTRACT_ID,
    toolName: prevResult.toolName ?? existing.toolName,
    serverId: prevResult.serverId ?? "mcp-primary",
    schemaVersion: prevResult.schemaVersion ?? "1.0.0",
    mutating: prevResult.mutating ?? false,
    riskLevel: prevResult.riskLevel ?? "low",
    requiresHitlApproval: prevResult.requiresHitlApproval ?? false,
    approvalStatus: nextApprovalStatus,
    approvalReason: parsed.data.approvalReason ?? prevResult.approvalReason ?? null,
    capabilityCheck: prevResult.capabilityCheck ?? {
      authorized: true,
      requiredScopes: [],
      grantedScopes: [],
      matchedScopes: [],
      missingScopes: [],
    },
    validatedArgumentKeys: prevResult.validatedArgumentKeys ?? [],
    proxyOverheadMs: prevResult.proxyOverheadMs ?? 0,
    proxyOverheadBudgetMs: F12_PROXY_OVERHEAD_BUDGET_MS,
    withinProxyOverheadBudget: (prevResult.proxyOverheadMs ?? 0) < F12_PROXY_OVERHEAD_BUDGET_MS,
    degradedFallbackUsed: existing.degradedFallbackUsed,
    executionMode: existing.degradedFallbackUsed ? "DEGRADED_LOCAL_POLICY" : "LIVE_PROXY",
    slaTargetMs: 500,
  };

  const payloadHash = computePayloadHash({
    payload: existing.payloadJson,
    approvalStatus: nextApprovalStatus,
    approvalReason: updatedResult.approvalReason,
    status: nextStatus,
  });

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
    toolName: existing.toolName,
    approvalStatus: nextApprovalStatus,
    payloadJson: existing.payloadJson as Prisma.InputJsonValue,
    resultJson: updatedResult as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Optimistic lock expectedVersion mismatch." } },
      409,
    );
  }

  const event = buildCloudEvent(F12_EVENT_TYPE, F12_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF12Delete(
  request: Request,
  id: string,
  deps?: F12HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "MCP tool invocation not found." } }, 404);
  }

  return jsonNoStore(
    {
      id,
      deleted: true,
      usageRefunded: false,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF12Stream(
  request: Request,
  id: string,
  deps?: F12HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "MCP tool invocation not found." } }, 404);
  }

  const events = [
    buildCloudEvent(F12_EVENT_TYPE, F12_EVENT_SOURCE, row.id, {
      stage: "SCHEMA_AND_CAPABILITY_VERIFIED",
      contractId: F12_CONTRACT_ID,
      toolName: row.toolName,
      approvalStatus: row.approvalStatus,
    }),
    buildCloudEvent(F12_EVENT_TYPE, F12_EVENT_SOURCE, row.id, {
      stage: "POLICY_PROXY_SETTLED",
      status: row.status,
      approvalStatus: row.approvalStatus,
      auditChecksum: row.auditChecksum,
    }),
  ];
  return createSseResponse(events);
}
