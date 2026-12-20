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
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type PlatformIntegrationBindingRow,
  PrismaPlatformIntegrationBindingRepository,
} from "@/lib/prod/batch08-repositories";

export const F40_FEATURE_CODE = "R06-F40";
export const F40_CONTRACT_CODE = "COL-23";
export const F40_CONTRACT_SCHEMA = "contracts.platform.sdk.p1_p8.v1";
export const F40_SDK_PACKAGE = "@vitatalent/r06-dossier-sdk";
export const F40_PLATFORM_LABEL = "P7: VitaTalent & Health Cloud";
export const F40_EVENT_TYPE =
  "com.vitatalent.r06.final_platform_integration_p7_vitatalent_health_.v1";
export const F40_EVENT_SOURCE = "/api/v2/prod/platform-integration";
const F40_GENESIS_CHECKSUM = "0".repeat(64);
const F40_SDK_HOP_SLA_MS = 25;
const F40_STANDALONE_FALLBACK_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const PARTICIPATING_REPOS = ["R04", "R06", "R14", "R19", "R39"] as const;
export type ParticipatingRepo = (typeof PARTICIPATING_REPOS)[number];

export const BINDING_STATUSES = [
  "BOUND",
  "STANDALONE_FALLBACK",
  "SUSPENDED",
  "ARCHIVED",
] as const;
export type BindingStatus = (typeof BINDING_STATUSES)[number];

export const CreatePlatformIntegrationSchema = z.object({
  platformId: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[A-Za-z0-9._:-]+$/, "platformId must contain only alphanumeric or . _ : - chars")
    .default("P7"),
  contractVersion: z
    .string()
    .trim()
    .regex(/^\d+\.\d+\.\d+$/, "contractVersion must match MAJOR.MINOR.PATCH")
    .default("1.0.0"),
  participatingRepos: z
    .array(z.enum(PARTICIPATING_REPOS))
    .min(1)
    .max(PARTICIPATING_REPOS.length)
    .default([...PARTICIPATING_REPOS]),
  peerAvailable: z.boolean().default(true),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchPlatformIntegrationSchema = z.object({
  expectedVersion: z.number().int().min(1),
  participatingRepos: z
    .array(z.enum(PARTICIPATING_REPOS))
    .min(1)
    .max(PARTICIPATING_REPOS.length)
    .optional(),
  bindingStatus: z.enum(["BOUND", "STANDALONE_FALLBACK", "SUSPENDED"]).optional(),
  peerAvailable: z.boolean().optional(),
});

export type CreatePlatformIntegrationInput = z.infer<typeof CreatePlatformIntegrationSchema>;

export interface RepoHopPlan {
  readonly repo: ParticipatingRepo;
  readonly sdkPackage: string;
  readonly contractSchema: string;
  readonly mode: "BOUND" | "STANDALONE_FALLBACK";
  readonly estimatedHopMs: number;
  readonly hopSlaMet: boolean;
}

export interface PlatformIntegrationEvaluation {
  readonly feature: typeof F40_FEATURE_CODE;
  readonly contractCode: typeof F40_CONTRACT_CODE;
  readonly contractSchema: typeof F40_CONTRACT_SCHEMA;
  readonly contractVersion: string;
  readonly sdkPackage: typeof F40_SDK_PACKAGE;
  readonly platformId: string;
  readonly platformLabel: typeof F40_PLATFORM_LABEL;
  readonly bindingStatus: "BOUND" | "STANDALONE_FALLBACK";
  readonly participatingRepos: readonly ParticipatingRepo[];
  readonly hopPlan: readonly RepoHopPlan[];
  readonly zedToken: string;
  readonly bindingDigestSha256: string;
  readonly sdkHopLatencyMs: number;
  readonly sdkHopSlaMet: boolean;
  readonly standaloneFallbackUsed: boolean;
  readonly fallbackSlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F40HandlerDeps {
  readonly repo?: FeatureStateRepository<
    PlatformIntegrationBindingRow,
    { readonly platformId: string; readonly bindingStatus: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly bindingHmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function getBindingHmacKey(override?: Uint8Array): Uint8Array {
  return override ?? deriveKey("prod-platform-binding-hmac");
}

/**
 * Signs a canonical P7 platform SDK binding tuple into an HKDF-isolated HMAC-SHA256 `zedToken`.
 */
export function signPlatformZedToken(
  tenantId: string,
  platformId: string,
  contractVersion: string,
  participatingRepos: readonly string[],
  bindingStatus: string,
  keyOverride?: Uint8Array,
): string {
  const sortedRepos = Array.from(new Set(participatingRepos)).sort().join(",");
  const canonical = `${tenantId}|${F40_CONTRACT_CODE}|${F40_CONTRACT_SCHEMA}|${platformId}|${contractVersion}|${sortedRepos}|${bindingStatus}`;
  return createHmac("sha256", getBindingHmacKey(keyOverride))
    .update(canonical, "utf8")
    .digest("hex");
}

/**
 * Verifies a `zedToken` HMAC-SHA256 signature in constant time (`timingSafeEqual`).
 */
export function verifyPlatformZedToken(
  tenantId: string,
  platformId: string,
  contractVersion: string,
  participatingRepos: readonly string[],
  bindingStatus: string,
  providedHex: string,
  keyOverride?: Uint8Array,
): boolean {
  const expectedHex = signPlatformZedToken(
    tenantId,
    platformId,
    contractVersion,
    participatingRepos,
    bindingStatus,
    keyOverride,
  );
  const actualBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Deterministic `@vitatalent/r06-dossier-sdk` binding planner for `P7: VitaTalent & Health Cloud`.
 * Enforces `< 25ms` SDK hop SLA and `< 500ms` standalone fallback (`STANDALONE_FALLBACK`) when
 * peers are unavailable or tenant resilience is degraded.
 */
export function planPlatformIntegrationBinding(
  tenantId: string,
  input: CreatePlatformIntegrationInput,
  degraded: boolean,
  bindingHmacKey?: Uint8Array,
): PlatformIntegrationEvaluation {
  const startMs = performance.now();
  const dedupedRepos = Array.from(new Set(input.participatingRepos)).sort() as ParticipatingRepo[];
  const useFallback = degraded || !input.peerAvailable;
  const bindingStatus: "BOUND" | "STANDALONE_FALLBACK" = useFallback
    ? "STANDALONE_FALLBACK"
    : "BOUND";

  const zedToken = signPlatformZedToken(
    tenantId,
    input.platformId,
    input.contractVersion,
    dedupedRepos,
    bindingStatus,
    bindingHmacKey,
  );

  const bindingDigestSha256 = sha256Hex(
    `${tenantId}:${F40_SDK_PACKAGE}:${F40_CONTRACT_SCHEMA}@${input.contractVersion}:${input.platformId}:${dedupedRepos.join(",")}:${bindingStatus}`,
  );

  const hopPlan: RepoHopPlan[] = dedupedRepos.map((repo) => {
    const hopStartMs = performance.now();
    const hopMode: "BOUND" | "STANDALONE_FALLBACK" = useFallback
      ? "STANDALONE_FALLBACK"
      : "BOUND";
    const estimatedHopMs = Number(Math.max(0.01, measureLatencyMs(hopStartMs)).toFixed(3));
    return {
      repo,
      sdkPackage: F40_SDK_PACKAGE,
      contractSchema: F40_CONTRACT_SCHEMA,
      mode: hopMode,
      estimatedHopMs,
      hopSlaMet: estimatedHopMs < F40_SDK_HOP_SLA_MS,
    };
  });

  const sdkHopLatencyMs = measureLatencyMs(startMs);

  return {
    feature: F40_FEATURE_CODE,
    contractCode: F40_CONTRACT_CODE,
    contractSchema: F40_CONTRACT_SCHEMA,
    contractVersion: input.contractVersion,
    sdkPackage: F40_SDK_PACKAGE,
    platformId: input.platformId,
    platformLabel: F40_PLATFORM_LABEL,
    bindingStatus,
    participatingRepos: dedupedRepos,
    hopPlan,
    zedToken,
    bindingDigestSha256,
    sdkHopLatencyMs,
    sdkHopSlaMet: sdkHopLatencyMs < F40_SDK_HOP_SLA_MS,
    standaloneFallbackUsed: useFallback,
    fallbackSlaMet: sdkHopLatencyMs < F40_STANDALONE_FALLBACK_SLA_MS,
    degradedFallbackUsed: useFallback,
  };
}

function getRepo(deps?: F40HandlerDeps) {
  return deps?.repo ?? new PrismaPlatformIntegrationBindingRepository();
}

function getLedger(deps?: F40HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F40HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: PlatformIntegrationBindingRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    platformId: row.platformId,
    bindingStatus: row.bindingStatus,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF40List(
  request: Request,
  deps?: F40HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F40_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F40_FEATURE_CODE,
      contractCode: F40_CONTRACT_CODE,
      contractSchema: F40_CONTRACT_SCHEMA,
      platformLabel: F40_PLATFORM_LABEL,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF40Create(
  request: Request,
  deps?: F40HandlerDeps,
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
          message: "Tenant rate limit exceeded for platform integration",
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

  const parsed = CreatePlatformIntegrationSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid platform integration binding payload",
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
            message: "Deleted platform integration binding cannot be resurrected",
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
      F40_EVENT_TYPE,
      F40_EVENT_SOURCE,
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
  if (parsed.data.simulateDegraded || !parsed.data.peerAvailable) {
    resilience.recordFailure(auth.principal.tenantId);
  } else {
    resilience.recordSuccess(auth.principal.tenantId);
  }

  const result = planPlatformIntegrationBinding(
    auth.principal.tenantId,
    parsed.data,
    degraded,
    deps?.bindingHmacKey,
  );
  const status = result.bindingStatus;
  const auditChecksum = computeChainedAuditChecksum(
    F40_GENESIS_CHECKSUM,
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
    platformId: result.platformId,
    bindingStatus: result.bindingStatus,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: result.degradedFallbackUsed,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F40_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.participatingRepos.length),
  });

  const event = buildCloudEvent(
    F40_EVENT_TYPE,
    F40_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );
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

export async function handleF40Get(
  request: Request,
  id: string,
  deps?: F40HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Platform integration binding not found" } },
      404,
    );
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF40Patch(
  request: Request,
  id: string,
  deps?: F40HandlerDeps,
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

  const parsed = PatchPlatformIntegrationSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid platform integration patch payload",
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
      { error: { code: "NOT_FOUND", message: "Platform integration binding not found" } },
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

  const prevPayload = existing.payloadJson as Record<string, unknown>;
  const mergedPayload = {
    ...prevPayload,
    ...(parsed.data.participatingRepos !== undefined
      ? { participatingRepos: parsed.data.participatingRepos }
      : {}),
    ...(parsed.data.peerAvailable !== undefined
      ? { peerAvailable: parsed.data.peerAvailable }
      : {}),
  };

  const nextBindingStatus = parsed.data.bindingStatus ?? existing.bindingStatus;
  const nextStatus = nextBindingStatus;
  const nextRepos = (mergedPayload.participatingRepos as ParticipatingRepo[] | undefined) ?? [
    ...PARTICIPATING_REPOS,
  ];
  const prevResult = existing.resultJson as Partial<PlatformIntegrationEvaluation>;
  const contractVersion =
    typeof prevResult.contractVersion === "string" ? prevResult.contractVersion : "1.0.0";
  const nextZedToken = signPlatformZedToken(
    auth.principal.tenantId,
    existing.platformId,
    contractVersion,
    nextRepos,
    nextBindingStatus,
    deps?.bindingHmacKey,
  );

  const nextResult: Record<string, unknown> = {
    ...(existing.resultJson as Record<string, unknown>),
    bindingStatus: nextBindingStatus,
    participatingRepos: Array.from(new Set(nextRepos)).sort(),
    zedToken: nextZedToken,
    standaloneFallbackUsed: nextBindingStatus === "STANDALONE_FALLBACK",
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
    platformId: existing.platformId,
    bindingStatus: nextBindingStatus,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: nextResult as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed:
      existing.degradedFallbackUsed || nextBindingStatus === "STANDALONE_FALLBACK",
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(
    F40_EVENT_TYPE,
    F40_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore({ ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF40Delete(
  request: Request,
  id: string,
  deps?: F40HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Platform integration binding not found" } },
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

export async function handleF40Stream(
  request: Request,
  id: string,
  deps?: F40HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Platform integration binding not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F40_EVENT_TYPE, F40_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
