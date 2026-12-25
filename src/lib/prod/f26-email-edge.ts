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
  type CommsDeliveryLogRow,
  PrismaCommsDeliveryLogRepository,
} from "@/lib/prod/batch06-repositories";

export const F26_FEATURE_CODE = "R06-F26";
export const F26_EVENT_TYPE = "com.vitatalent.r06.r25_branded_email_edge_inbound_reply_pipe.v1";
export const F26_EVENT_SOURCE = "/api/v2/prod/email-edge";
const F26_GENESIS_CHECKSUM = "0".repeat(64);
const F26_ENQUEUE_SLA_MS = 120;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const CreateEmailEdgeSchema = z.object({
  senderDomain: z
    .string()
    .trim()
    .min(3)
    .max(253)
    .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i, "senderDomain must be a valid domain"),
  dkimSelector: z.string().trim().min(1).max(64).default("dossier2026"),
  mtaStsMode: z.enum(["enforce", "testing", "none"]).default("enforce"),
  recipients: z.array(z.string().trim().email()).min(1).max(50),
  subject: z.string().trim().min(1).max(200),
  replyThreadId: z.string().trim().min(1).max(128),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchEmailEdgeSchema = z.object({
  expectedVersion: z.number().int().min(1),
  mtaStsMode: z.enum(["enforce", "testing", "none"]).optional(),
  status: z.enum(["ENQUEUED", "DELIVERED", "DEGRADED_ENQUEUED", "BOUNCED"]).optional(),
});

export type CreateEmailEdgeInput = z.infer<typeof CreateEmailEdgeSchema>;

export interface EmailEdgeDispatchResult {
  readonly senderDomain: string;
  readonly dkimSelector: string;
  readonly mtaStsMode: "enforce" | "testing" | "none";
  readonly recipientCount: number;
  readonly messageId: string;
  readonly dkimSignature: string;
  readonly inboundReplyToken: string;
  readonly bodyDigestSha256: string;
  readonly enqueueLatencyMs: number;
  readonly enqueueSlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F26HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CommsDeliveryLogRow,
    { readonly senderDomain: string; readonly recipientCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly dkimKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function getDkimKey(override?: Uint8Array): Uint8Array {
  return override ?? deriveKey("prod-email-dkim-hmac");
}

/**
 * Signs a canonical DKIM/MTA-STS envelope header with HKDF-isolated HMAC-SHA256.
 */
export function signEmailEdgeEnvelope(
  tenantId: string,
  senderDomain: string,
  replyThreadId: string,
  bodyDigestSha256: string,
  keyOverride?: Uint8Array,
): string {
  const canonical = `${tenantId}|${senderDomain.toLowerCase()}|${replyThreadId}|${bodyDigestSha256}`;
  return createHmac("sha256", getDkimKey(keyOverride)).update(canonical, "utf8").digest("hex");
}

/**
 * Verifies an inbound reply pipe signature in constant time (`timingSafeEqual`).
 */
export function verifyEmailEdgeEnvelope(
  tenantId: string,
  senderDomain: string,
  replyThreadId: string,
  bodyDigestSha256: string,
  providedHex: string,
  keyOverride?: Uint8Array,
): boolean {
  const expectedHex = signEmailEdgeEnvelope(
    tenantId,
    senderDomain,
    replyThreadId,
    bodyDigestSha256,
    keyOverride,
  );
  const actualBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function planEmailEdgeDispatch(
  tenantId: string,
  input: CreateEmailEdgeInput,
  degraded: boolean,
  dkimKey?: Uint8Array,
): EmailEdgeDispatchResult {
  const start = performance.now();
  const bodyDigestSha256 = sha256Hex(
    `${input.senderDomain}:${input.subject}:${input.replyThreadId}:${input.recipients.join(",")}`,
  );
  const dkimSignature = signEmailEdgeEnvelope(
    tenantId,
    input.senderDomain,
    input.replyThreadId,
    bodyDigestSha256,
    dkimKey,
  );
  const inboundReplyToken = `reply+${input.replyThreadId}.${dkimSignature.slice(0, 16)}@${input.senderDomain}`;
  const enqueueLatencyMs = Number((performance.now() - start).toFixed(3));

  return {
    senderDomain: input.senderDomain,
    dkimSelector: input.dkimSelector,
    mtaStsMode: degraded ? "testing" : input.mtaStsMode,
    recipientCount: input.recipients.length,
    messageId: `<${bodyDigestSha256.slice(0, 24)}@${input.senderDomain}>`,
    dkimSignature,
    inboundReplyToken,
    bodyDigestSha256,
    enqueueLatencyMs,
    enqueueSlaMet: enqueueLatencyMs < F26_ENQUEUE_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F26HandlerDeps) {
  return deps?.repo ?? new PrismaCommsDeliveryLogRepository();
}

function getLedger(deps?: F26HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F26HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CommsDeliveryLogRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    senderDomain: row.senderDomain,
    recipientCount: row.recipientCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF26List(
  request: Request,
  deps?: F26HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F26_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F26_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF26Create(
  request: Request,
  deps?: F26HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for email edge relay" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateEmailEdgeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid email edge dispatch payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted email delivery record cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F26_EVENT_TYPE, F26_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = planEmailEdgeDispatch(auth.principal.tenantId, parsed.data, degraded, deps?.dkimKey);
  const status = degraded ? "DEGRADED_ENQUEUED" : "ENQUEUED";
  const auditChecksum = computeChainedAuditChecksum(
    F26_GENESIS_CHECKSUM,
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
    senderDomain: parsed.data.senderDomain,
    recipientCount: parsed.data.recipients.length,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F26_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: parsed.data.recipients.length,
  });

  const event = buildCloudEvent(F26_EVENT_TYPE, F26_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF26Get(
  request: Request,
  id: string,
  deps?: F26HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Email delivery record not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF26Patch(
  request: Request,
  id: string,
  deps?: F26HandlerDeps,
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

  const parsed = PatchEmailEdgeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid email edge patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Email delivery record not found" } }, 404);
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
    ...(parsed.data.mtaStsMode !== undefined ? { mtaStsMode: parsed.data.mtaStsMode } : {}),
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
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F26_EVENT_TYPE, F26_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF26Delete(
  request: Request,
  id: string,
  deps?: F26HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Email delivery record not found" } }, 404);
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

export async function handleF26Stream(
  request: Request,
  id: string,
  deps?: F26HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Email delivery record not found" } }, 404);
  }

  const event = buildCloudEvent(F26_EVENT_TYPE, F26_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
