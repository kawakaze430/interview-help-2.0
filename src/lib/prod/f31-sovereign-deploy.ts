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
  type DeploymentReleaseMetaRow,
  PrismaDeploymentReleaseMetaRepository,
} from "@/lib/prod/batch07-repositories";

export const F31_FEATURE_CODE = "R06-F31";
export const F31_EVENT_TYPE =
  "com.vitatalent.r06.air_gapped_sovereign_docker_helm_bundle.v1";
export const F31_EVENT_SOURCE = "/api/v2/prod/sovereign-deploy";
export const F31_COLD_BOOT_SLA_SECONDS = 90;
const F31_GENESIS_CHECKSUM = "0".repeat(64);
const F31_DEGRADED_LATENCY_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_DIGEST_REGEX = /^sha256:[a-f0-9]{64}$/;
const DNS_1123_REGEX = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const REGISTRY_MIRROR_REGEX = /^[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._-]+)*$/i;

export const SovereignImageSchema = z.object({
  name: z.string().trim().min(1).max(128),
  digest: z
    .string()
    .trim()
    .regex(SHA256_DIGEST_REGEX, "image digest must be pinned as sha256:<64 hex chars>"),
  sizeMb: z.number().int().min(10).max(4096).default(180),
});

export const NonRootSecurityContextSchema = z.object({
  runAsNonRoot: z.literal(true),
  runAsUser: z.number().int().min(1000).max(65534),
  readOnlyRootFilesystem: z.literal(true),
  allowPrivilegeEscalation: z.literal(false),
});

export const CreateSovereignDeploySchema = z.object({
  releaseName: z
    .string()
    .trim()
    .min(1)
    .max(63)
    .regex(DNS_1123_REGEX, "releaseName must be a valid DNS-1123 label"),
  namespace: z
    .string()
    .trim()
    .min(1)
    .max(63)
    .regex(DNS_1123_REGEX, "namespace must be a valid DNS-1123 label")
    .default("vitatalent-sovereign"),
  chartVersion: z
    .string()
    .trim()
    .regex(SEMVER_REGEX, "chartVersion must be valid semver (e.g. 1.4.2)"),
  replicaCount: z.number().int().min(1).max(20).default(2),
  registryMirror: z
    .string()
    .trim()
    .min(3)
    .max(255)
    .regex(REGISTRY_MIRROR_REGEX, "registryMirror must be a valid internal registry host/path"),
  airGappedMirror: z.literal(true).default(true),
  images: z.array(SovereignImageSchema).min(1).max(16),
  securityContext: NonRootSecurityContextSchema.default({
    runAsNonRoot: true,
    runAsUser: 10001,
    readOnlyRootFilesystem: true,
    allowPrivilegeEscalation: false,
  }),
  helmValues: z.record(z.string(), z.unknown()).default({}),
  includeDatabaseInit: z.boolean().default(true),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchSovereignDeploySchema = z.object({
  expectedVersion: z.number().int().min(1),
  chartVersion: z
    .string()
    .trim()
    .regex(SEMVER_REGEX, "chartVersion must be valid semver (e.g. 1.4.2)")
    .optional(),
  replicaCount: z.number().int().min(1).max(20).optional(),
  status: z
    .enum(["RECONCILED", "DEPLOYED", "DEGRADED_RECONCILED", "FAILED"])
    .optional(),
  helmValues: z.record(z.string(), z.unknown()).optional(),
});

export type CreateSovereignDeployInput = z.infer<typeof CreateSovereignDeploySchema>;

export interface SovereignDeployReconcileResult {
  readonly releaseName: string;
  readonly namespace: string;
  readonly chartVersion: string;
  readonly replicaCount: number;
  readonly registryMirror: string;
  readonly airGappedMirror: true;
  readonly pinnedImageRefs: readonly string[];
  readonly imageCount: number;
  readonly totalImageSizeMb: number;
  readonly nonRootEnforced: boolean;
  readonly helmValuesSha256: string;
  readonly manifestDigestSha256: string;
  readonly estimatedColdBootSeconds: number;
  readonly coldBootSlaSeconds: number;
  readonly coldBootSlaMet: boolean;
  readonly reconcileLatencyMs: number;
  readonly degradedFallbackUsed: boolean;
  readonly fallbackProfile: "cached-single-node-bundle" | "full-ha-gitops";
}

export interface F31HandlerDeps {
  readonly repo?: FeatureStateRepository<
    DeploymentReleaseMetaRow,
    { readonly chartVersion: string; readonly replicaCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Deterministic declarative GitOps manifest reconciliation for air-gapped
 * Docker/Helm bundles. Validates digest pinning, non-root security context,
 * Helm values SHA-256 checksum, and < 90s cold cluster boot SLA.
 */
export function reconcileSovereignHelmBundle(
  tenantId: string,
  input: CreateSovereignDeployInput,
  degraded: boolean,
): SovereignDeployReconcileResult {
  const start = performance.now();
  const effectiveReplicas = degraded ? 1 : input.replicaCount;

  const pinnedImageRefs = [...input.images]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((img) => `${input.registryMirror}/${img.name}@${img.digest}`);

  const totalImageSizeMb = input.images.reduce((sum, img) => sum + img.sizeMb, 0);

  const helmValuesSha256 = sha256Hex(
    canonicalJson({
      tenantId,
      releaseName: input.releaseName,
      namespace: input.namespace,
      chartVersion: input.chartVersion,
      replicaCount: effectiveReplicas,
      securityContext: input.securityContext,
      values: input.helmValues,
    }),
  );

  const manifestDigestSha256 = sha256Hex(
    canonicalJson({
      tenantId,
      airGappedMirror: input.airGappedMirror,
      pinnedImageRefs,
      helmValuesSha256,
      fallbackProfile: degraded ? "cached-single-node-bundle" : "full-ha-gitops",
    }),
  );

  const baseBootSeconds = degraded ? 14 : 18;
  const pullSeconds = degraded
    ? Math.ceil(totalImageSizeMb / 1200)
    : Math.ceil(totalImageSizeMb / 400);
  const replicaInitSeconds = effectiveReplicas * 3;
  const dbInitSeconds = input.includeDatabaseInit ? (degraded ? 8 : 12) : 0;
  const estimatedColdBootSeconds =
    baseBootSeconds + pullSeconds + replicaInitSeconds + dbInitSeconds;

  const nonRootEnforced =
    input.securityContext.runAsNonRoot === true &&
    input.securityContext.runAsUser >= 1000 &&
    input.securityContext.readOnlyRootFilesystem === true &&
    input.securityContext.allowPrivilegeEscalation === false;

  const reconcileLatencyMs = Number((performance.now() - start).toFixed(3));

  return {
    releaseName: input.releaseName,
    namespace: input.namespace,
    chartVersion: input.chartVersion,
    replicaCount: effectiveReplicas,
    registryMirror: input.registryMirror,
    airGappedMirror: true,
    pinnedImageRefs,
    imageCount: input.images.length,
    totalImageSizeMb,
    nonRootEnforced,
    helmValuesSha256,
    manifestDigestSha256,
    estimatedColdBootSeconds,
    coldBootSlaSeconds: F31_COLD_BOOT_SLA_SECONDS,
    coldBootSlaMet: estimatedColdBootSeconds < F31_COLD_BOOT_SLA_SECONDS,
    reconcileLatencyMs,
    degradedFallbackUsed: degraded,
    fallbackProfile: degraded ? "cached-single-node-bundle" : "full-ha-gitops",
  };
}

function getRepo(deps?: F31HandlerDeps) {
  return deps?.repo ?? new PrismaDeploymentReleaseMetaRepository();
}

function getLedger(deps?: F31HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F31HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: DeploymentReleaseMetaRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    chartVersion: row.chartVersion,
    replicaCount: row.replicaCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF31List(
  request: Request,
  deps?: F31HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F31_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F31_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF31Create(
  request: Request,
  deps?: F31HandlerDeps,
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
          message: "Tenant rate limit exceeded for sovereign deploy reconciliation",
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

  const parsed = CreateSovereignDeploySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid sovereign Docker/Helm bundle payload",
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
            message: "Deleted sovereign deployment release cannot be resurrected",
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
      F31_EVENT_TYPE,
      F31_EVENT_SOURCE,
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

  const result = reconcileSovereignHelmBundle(auth.principal.tenantId, parsed.data, degraded);
  if (!result.coldBootSlaMet) {
    return jsonNoStore(
      {
        error: {
          code: "COLD_BOOT_SLA_EXCEEDED",
          message: `Estimated cold boot ${result.estimatedColdBootSeconds}s exceeds < ${F31_COLD_BOOT_SLA_SECONDS}s SLA`,
        },
      },
      400,
    );
  }

  const status = degraded ? "DEGRADED_RECONCILED" : "RECONCILED";
  const auditChecksum = computeChainedAuditChecksum(
    F31_GENESIS_CHECKSUM,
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
    chartVersion: parsed.data.chartVersion,
    replicaCount: result.replicaCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F31_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: parsed.data.images.length,
  });

  const latencyMs = Number((performance.now() - startMs).toFixed(2));
  const event = buildCloudEvent(
    F31_EVENT_TYPE,
    F31_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );

  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      degradedLatencySlaMet: latencyMs < F31_DEGRADED_LATENCY_SLA_MS,
      event,
      latencyMs,
    },
    201,
  );
}

export async function handleF31Get(
  request: Request,
  id: string,
  deps?: F31HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Sovereign deployment release not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF31Patch(
  request: Request,
  id: string,
  deps?: F31HandlerDeps,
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

  const parsed = PatchSovereignDeploySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid sovereign deployment patch payload",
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
      { error: { code: "NOT_FOUND", message: "Sovereign deployment release not found" } },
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
  const nextChartVersion = parsed.data.chartVersion ?? existing.chartVersion;
  const nextReplicaCount = parsed.data.replicaCount ?? existing.replicaCount;

  const existingPayload = existing.payloadJson as Record<string, unknown>;
  const mergedPayload = {
    ...existingPayload,
    chartVersion: nextChartVersion,
    replicaCount: nextReplicaCount,
    ...(parsed.data.helmValues !== undefined ? { helmValues: parsed.data.helmValues } : {}),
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
    chartVersion: nextChartVersion,
    replicaCount: nextReplicaCount,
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

  const event = buildCloudEvent(
    F31_EVENT_TYPE,
    F31_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF31Delete(
  request: Request,
  id: string,
  deps?: F31HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Sovereign deployment release not found" } },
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

export async function handleF31Stream(
  request: Request,
  id: string,
  deps?: F31HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Sovereign deployment release not found" } },
      404,
    );
  }

  const event = buildCloudEvent(
    F31_EVENT_TYPE,
    F31_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}
