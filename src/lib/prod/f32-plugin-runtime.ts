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
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type InstalledExtensionRow,
  PrismaInstalledExtensionRepository,
} from "@/lib/prod/batch07-repositories";

export const F32_FEATURE_CODE = "R06-F32";
export const F32_EVENT_TYPE = "com.vitatalent.r06.sandboxed_plugin_marketplace_hook_runtime.v1";
export const F32_EVENT_SOURCE = "/api/v2/prod/plugin-runtime";
const F32_GENESIS_CHECKSUM = "0".repeat(64);
const F32_COLD_START_SLA_MS = 20;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const ALLOWED_CAPABILITIES = [
  "hook:interview.before_score",
  "hook:interview.after_score",
  "hook:resume.enrich",
  "hook:offer.benchmark",
  "storage:kv.read",
  "storage:kv.write",
  "net:egress.allowlisted",
] as const;

export const CreatePluginRuntimeSchema = z.object({
  pluginSlug: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, "pluginSlug must be lowercase kebab-case"),
  semver: z
    .string()
    .trim()
    .regex(/^\d+\.\d+\.\d+$/, "semver must match MAJOR.MINOR.PATCH"),
  capabilities: z.array(z.enum(ALLOWED_CAPABILITIES)).min(1).max(16),
  maxMemoryMb: z.number().int().min(16).max(256).default(64),
  timeoutMs: z.number().int().min(5).max(500).default(50),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchPluginRuntimeSchema = z.object({
  expectedVersion: z.number().int().min(1),
  capabilities: z.array(z.enum(ALLOWED_CAPABILITIES)).min(1).max(16).optional(),
  status: z.enum(["INSTALLED", "SUSPENDED", "DEGRADED_SANDBOX"]).optional(),
});

export type CreatePluginRuntimeInput = z.infer<typeof CreatePluginRuntimeSchema>;

export interface PluginRuntimeEvaluation {
  readonly pluginSlug: string;
  readonly semver: string;
  readonly grantedCapabilities: readonly string[];
  readonly capabilityCount: number;
  readonly maxMemoryMb: number;
  readonly timeoutMs: number;
  readonly manifestDigestSha256: string;
  readonly manifestSignatureHex: string;
  readonly coldStartMs: number;
  readonly coldStartSlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F32HandlerDeps {
  readonly repo?: FeatureStateRepository<
    InstalledExtensionRow,
    { readonly pluginSlug: string; readonly capabilityCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly manifestKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function getManifestKey(override?: Uint8Array): Uint8Array {
  return override ?? deriveKey("prod-plugin-manifest-hmac");
}

/**
 * Signs a canonical plugin capability manifest using HKDF-isolated HMAC-SHA256.
 */
export function signPluginManifest(
  tenantId: string,
  pluginSlug: string,
  semver: string,
  capabilities: readonly string[],
  keyOverride?: Uint8Array,
): string {
  const sortedCaps = Array.from(new Set(capabilities)).sort().join(",");
  const canonical = `${tenantId}|${pluginSlug}|${semver}|${sortedCaps}`;
  return createHmac("sha256", getManifestKey(keyOverride)).update(canonical, "utf8").digest("hex");
}

/**
 * Verifies a plugin capability manifest signature in constant time (`timingSafeEqual`).
 */
export function verifyPluginManifest(
  tenantId: string,
  pluginSlug: string,
  semver: string,
  capabilities: readonly string[],
  providedHex: string,
  keyOverride?: Uint8Array,
): boolean {
  const expectedHex = signPluginManifest(tenantId, pluginSlug, semver, capabilities, keyOverride);
  const actualBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function evaluatePluginSandbox(
  tenantId: string,
  input: CreatePluginRuntimeInput,
  degraded: boolean,
  manifestKey?: Uint8Array,
): PluginRuntimeEvaluation {
  const start = performance.now();
  const deduped = Array.from(new Set(input.capabilities)).sort();
  // In degraded mode, strip network egress and write capabilities to read-only safe subset.
  const grantedCapabilities = degraded
    ? deduped.filter((c) => !c.startsWith("net:") && !c.endsWith(".write"))
    : deduped;
  const manifestDigestSha256 = sha256Hex(
    `${tenantId}:${input.pluginSlug}@${input.semver}:${grantedCapabilities.join(",")}`,
  );
  const manifestSignatureHex = signPluginManifest(
    tenantId,
    input.pluginSlug,
    input.semver,
    grantedCapabilities,
    manifestKey,
  );
  const coldStartMs = Number((performance.now() - start).toFixed(3));

  return {
    pluginSlug: input.pluginSlug,
    semver: input.semver,
    grantedCapabilities,
    capabilityCount: grantedCapabilities.length,
    maxMemoryMb: degraded ? Math.min(input.maxMemoryMb, 32) : input.maxMemoryMb,
    timeoutMs: degraded ? Math.min(input.timeoutMs, 20) : input.timeoutMs,
    manifestDigestSha256,
    manifestSignatureHex,
    coldStartMs,
    coldStartSlaMet: coldStartMs < F32_COLD_START_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F32HandlerDeps) {
  return deps?.repo ?? new PrismaInstalledExtensionRepository();
}

function getLedger(deps?: F32HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F32HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: InstalledExtensionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    pluginSlug: row.pluginSlug,
    capabilityCount: row.capabilityCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF32List(
  request: Request,
  deps?: F32HandlerDeps,
): Promise<NextResponse> {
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

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F32_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F32_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF32Create(
  request: Request,
  deps?: F32HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for plugin runtime" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreatePluginRuntimeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid plugin runtime manifest payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted plugin extension cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F32_EVENT_TYPE, F32_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluatePluginSandbox(auth.principal.tenantId, parsed.data, degraded, deps?.manifestKey);
  const status = degraded ? "DEGRADED_SANDBOX" : "INSTALLED";
  const auditChecksum = computeChainedAuditChecksum(
    F32_GENESIS_CHECKSUM,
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
    pluginSlug: parsed.data.pluginSlug,
    capabilityCount: result.capabilityCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F32_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.capabilityCount),
  });

  const event = buildCloudEvent(F32_EVENT_TYPE, F32_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF32Get(
  request: Request,
  id: string,
  deps?: F32HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Plugin extension not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF32Patch(
  request: Request,
  id: string,
  deps?: F32HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = PatchPluginRuntimeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid plugin runtime patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Plugin extension not found" } }, 404);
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
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    ...(parsed.data.capabilities !== undefined ? { capabilities: parsed.data.capabilities } : {}),
  };
  const nextCapCount =
    parsed.data.capabilities !== undefined
      ? new Set(parsed.data.capabilities).size
      : existing.capabilityCount;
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
    capabilityCount: nextCapCount,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F32_EVENT_TYPE, F32_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF32Delete(
  request: Request,
  id: string,
  deps?: F32HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Plugin extension not found" } }, 404);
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

export async function handleF32Stream(
  request: Request,
  id: string,
  deps?: F32HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Plugin extension not found" } }, 404);
  }

  const event = buildCloudEvent(F32_EVENT_TYPE, F32_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
