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
  type McpCareerCoachSessionRow,
  PrismaMcpCareerCoachSessionRepository,
} from "@/lib/prod/batch16-repositories";

export const F77_FEATURE_CODE = "R06-F77";
export const F77_EVENT_TYPE = "com.vitatalent.r06.mcp_personal_career_coach_server.v1";
export const F77_EVENT_SOURCE = "/api/v2/prod/mcp-career-coach";
const F77_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const ALLOWED_PERSONAL_SCOPES = [
  "r06:dossier:read",
  "r06:weakspots:read",
  "r06:schedule:read",
  "r06:drills:run",
  "r06:stories:read",
  "r06:readiness:read",
] as const;

export type McpPersonalScope = (typeof ALLOWED_PERSONAL_SCOPES)[number];

export interface McpToolDescriptor {
  readonly name: string;
  readonly mode: "read" | "drill";
  readonly requiredScope: McpPersonalScope;
  readonly description: string;
  readonly crossUserAccess: false;
}

export const MCP_PERSONAL_COACH_TOOLS: readonly McpToolDescriptor[] = [
  {
    name: "get_personal_dossier",
    mode: "read",
    requiredScope: "r06:dossier:read",
    description: "Read the authenticated candidate's own interview prep dossier summary.",
    crossUserAccess: false,
  },
  {
    name: "list_personal_weakspots",
    mode: "read",
    requiredScope: "r06:weakspots:read",
    description: "Read ranked personal skill and behavioral weakspots from prior practice.",
    crossUserAccess: false,
  },
  {
    name: "get_prep_schedule",
    mode: "read",
    requiredScope: "r06:schedule:read",
    description: "Read upcoming personal study blocks and interview loop dates.",
    crossUserAccess: false,
  },
  {
    name: "run_targeted_drill",
    mode: "drill",
    requiredScope: "r06:drills:run",
    description: "Execute a bounded personal practice drill against a selected competency.",
    crossUserAccess: false,
  },
  {
    name: "get_star_stories",
    mode: "read",
    requiredScope: "r06:stories:read",
    description: "Read the authenticated candidate's personal STAR story bank.",
    crossUserAccess: false,
  },
  {
    name: "get_readiness_snapshot",
    mode: "read",
    requiredScope: "r06:readiness:read",
    description: "Read the authenticated candidate's current interview readiness snapshot.",
    crossUserAccess: false,
  },
] as const;

export const CreateMcpCoachSessionSchema = z
  .object({
    clientAgentName: z.string().trim().min(2).max(120),
    requestedScopes: z.array(z.enum(ALLOWED_PERSONAL_SCOPES)).min(1).max(6),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const PatchMcpCoachSessionSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    status: z.enum(["ACTIVE", "REVOKED", "DEGRADED_FALLBACK"]).optional(),
    requestedScopes: z.array(z.enum(ALLOWED_PERSONAL_SCOPES)).min(1).max(6).optional(),
  })
  .strict();

export type CreateMcpCoachSessionInput = z.infer<typeof CreateMcpCoachSessionSchema>;

export interface McpCoachSessionResult {
  readonly clientAgentName: string;
  readonly r22PolicyVersion: "R22-STRICT-PERSONAL-V1";
  readonly requestedScopes: readonly McpPersonalScope[];
  readonly scopeVerified: true;
  readonly exposedToolsCount: 6;
  readonly tools: readonly McpToolDescriptor[];
  readonly sessionPolicySha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F77HandlerDeps {
  readonly repo?: FeatureStateRepository<
    McpCareerCoachSessionRow,
    { readonly exposedToolsCount: number; readonly scopeVerified: boolean }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function buildMcpCoachManifest(
  input: CreateMcpCoachSessionInput,
  degraded: boolean,
): McpCoachSessionResult {
  const uniqueScopes = Array.from(new Set(input.requestedScopes)).sort() as McpPersonalScope[];
  const sessionPolicySha256 = sha256Hex(
    `${F77_FEATURE_CODE}|R22-STRICT-PERSONAL-V1|${input.clientAgentName}|${uniqueScopes.join(",")}`,
  );
  return {
    clientAgentName: input.clientAgentName,
    r22PolicyVersion: "R22-STRICT-PERSONAL-V1",
    requestedScopes: uniqueScopes,
    scopeVerified: true,
    exposedToolsCount: 6,
    tools: MCP_PERSONAL_COACH_TOOLS,
    sessionPolicySha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F77HandlerDeps) {
  return deps?.repo ?? new PrismaMcpCareerCoachSessionRepository();
}

function getLedger(deps?: F77HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F77HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: McpCareerCoachSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    exposedToolsCount: row.exposedToolsCount,
    scopeVerified: row.scopeVerified,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF77List(
  request: Request,
  deps?: F77HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F77_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F77_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF77Create(
  request: Request,
  deps?: F77HandlerDeps,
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
          message: "Tenant rate limit exceeded for MCP personal career-coach server",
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

  const parsed = CreateMcpCoachSessionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid MCP career-coach session request (only R22 personal scopes allowed)",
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
            message: "Deleted MCP career-coach session cannot be resurrected",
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
      F77_EVENT_TYPE,
      F77_EVENT_SOURCE,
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

  const result = buildMcpCoachManifest(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F77_GENESIS_CHECKSUM,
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
    exposedToolsCount: result.exposedToolsCount,
    scopeVerified: result.scopeVerified,
    payloadJson: {
      clientAgentName: parsed.data.clientAgentName,
      requestedScopes: result.requestedScopes,
    } as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F77_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F77_EVENT_TYPE, F77_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF77Get(
  request: Request,
  id: string,
  deps?: F77HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "MCP career-coach session not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF77Patch(
  request: Request,
  id: string,
  deps?: F77HandlerDeps,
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

  const parsed = PatchMcpCoachSessionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid MCP career-coach session patch payload",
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
      { error: { code: "NOT_FOUND", message: "MCP career-coach session not found" } },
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
  const prevResult = existing.resultJson as unknown as McpCoachSessionResult;
  const nextScopes = parsed.data.requestedScopes
    ? (Array.from(new Set(parsed.data.requestedScopes)).sort() as McpPersonalScope[])
    : prevResult.requestedScopes;
  const nextResult: McpCoachSessionResult = parsed.data.requestedScopes
    ? {
        ...prevResult,
        requestedScopes: nextScopes,
        scopeVerified: true,
        exposedToolsCount: 6,
        sessionPolicySha256: sha256Hex(
          `${F77_FEATURE_CODE}|R22-STRICT-PERSONAL-V1|${prevResult.clientAgentName}|${nextScopes.join(",")}`,
        ),
      }
    : prevResult;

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
    exposedToolsCount: 6,
    scopeVerified: true,
    payloadJson: {
      clientAgentName: prevResult.clientAgentName,
      requestedScopes: nextScopes,
    } as unknown as Prisma.InputJsonValue,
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

  const event = buildCloudEvent(F77_EVENT_TYPE, F77_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF77Delete(
  request: Request,
  id: string,
  deps?: F77HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "MCP career-coach session not found" } },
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

export async function handleF77Stream(
  request: Request,
  id: string,
  deps?: F77HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "MCP career-coach session not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F77_EVENT_TYPE, F77_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
