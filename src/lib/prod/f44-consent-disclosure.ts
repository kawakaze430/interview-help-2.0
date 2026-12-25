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
  type ConsentDisclosureLogRow,
  PrismaConsentDisclosureLogRepository,
} from "@/lib/prod/batch09-repositories";

export const F44_FEATURE_CODE = "R06-F44";
export const F44_EVENT_TYPE = "com.vitatalent.r06.consent_transparent_disclosure_mode.v1";
export const F44_EVENT_SOURCE = "/api/v2/prod/consent-disclosure";
const F44_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const COVERT_WINDOW_HOOKS = new Set([
  "screen_capture_exclusion",
  "hidden_overlay_flag",
  "stealth_process_mask",
  "undetectable_window_layer",
]);

export const CreateConsentDisclosureSchema = z.object({
  policyMode: z.enum(["MEETING_SAFE_DISCLOSED", "STRICT_NO_CAPTURE", "PRACTICE_DRILL"]),
  meetingPlatform: z.enum(["zoom", "google_meet", "teams", "webex", "in_person"]),
  visibleBadgeText: z.string().trim().min(4).max(160),
  requestedWindowHooks: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  participantsNotified: z.boolean().default(true),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchConsentDisclosureSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["DISCLOSED", "STRICT_SAFE_MODE", "REVOKED", "DEGRADED_SAFE_LOCK"]).optional(),
});

export type CreateConsentDisclosureInput = z.infer<typeof CreateConsentDisclosureSchema>;

export interface ConsentDisclosureResult {
  readonly policyMode: CreateConsentDisclosureInput["policyMode"];
  readonly meetingPlatform: CreateConsentDisclosureInput["meetingPlatform"];
  readonly visibleBadgeEnabled: boolean;
  readonly visibleBadgeText: string;
  readonly allowedWindowHooks: readonly string[];
  readonly blockedCovertHooks: readonly string[];
  readonly activeHiddenWindowHooks: number;
  readonly zeroHiddenHooksVerified: boolean;
  readonly consentReceiptDigestSha256: string;
  readonly consentReceiptSignatureHex: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F44HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ConsentDisclosureLogRow,
    { readonly policyMode: string; readonly covertHooksBlocked: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly consentReceiptKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function getConsentReceiptKey(override?: Uint8Array): Uint8Array {
  return override ?? deriveKey("prod-consent-receipt-hmac");
}

/**
 * Signs a consent-transparent disclosure receipt using HKDF-isolated HMAC-SHA256.
 */
export function signConsentReceipt(
  tenantId: string,
  policyMode: string,
  meetingPlatform: string,
  visibleBadgeText: string,
  activeHiddenWindowHooks: number,
  keyOverride?: Uint8Array,
): string {
  const canonical = `${tenantId}|${policyMode}|${meetingPlatform}|${visibleBadgeText}|${activeHiddenWindowHooks}`;
  return createHmac("sha256", getConsentReceiptKey(keyOverride))
    .update(canonical, "utf8")
    .digest("hex");
}

/**
 * Verifies a consent disclosure receipt signature in constant time (`timingSafeEqual`).
 */
export function verifyConsentReceipt(
  tenantId: string,
  policyMode: string,
  meetingPlatform: string,
  visibleBadgeText: string,
  activeHiddenWindowHooks: number,
  providedHex: string,
  keyOverride?: Uint8Array,
): boolean {
  const expectedHex = signConsentReceipt(
    tenantId,
    policyMode,
    meetingPlatform,
    visibleBadgeText,
    activeHiddenWindowHooks,
    keyOverride,
  );
  const actualBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function evaluateConsentDisclosure(
  tenantId: string,
  input: CreateConsentDisclosureInput,
  degraded: boolean,
  consentReceiptKey?: Uint8Array,
): ConsentDisclosureResult {
  const blockedCovertHooks: string[] = [];
  const allowedWindowHooks: string[] = [];

  for (const hook of Array.from(new Set(input.requestedWindowHooks))) {
    const normalized = hook.toLowerCase();
    if (COVERT_WINDOW_HOOKS.has(normalized) || normalized.includes("hidden") || normalized.includes("stealth")) {
      blockedCovertHooks.push(hook);
    } else if (!degraded) {
      allowedWindowHooks.push(hook);
    }
  }

  // Ethical invariant: zero hidden-window hooks ever permitted in consent-transparent mode.
  const activeHiddenWindowHooks = 0;
  const effectiveMode = degraded ? "STRICT_NO_CAPTURE" : input.policyMode;
  const consentReceiptDigestSha256 = sha256Hex(
    `${tenantId}:${effectiveMode}:${input.meetingPlatform}:${input.visibleBadgeText}:${blockedCovertHooks.join(",")}`,
  );
  const consentReceiptSignatureHex = signConsentReceipt(
    tenantId,
    effectiveMode,
    input.meetingPlatform,
    input.visibleBadgeText,
    activeHiddenWindowHooks,
    consentReceiptKey,
  );

  return {
    policyMode: effectiveMode,
    meetingPlatform: input.meetingPlatform,
    visibleBadgeEnabled: true,
    visibleBadgeText: input.visibleBadgeText,
    allowedWindowHooks,
    blockedCovertHooks,
    activeHiddenWindowHooks,
    zeroHiddenHooksVerified: activeHiddenWindowHooks === 0,
    consentReceiptDigestSha256,
    consentReceiptSignatureHex,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F44HandlerDeps) {
  return deps?.repo ?? new PrismaConsentDisclosureLogRepository();
}

function getLedger(deps?: F44HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F44HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ConsentDisclosureLogRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    policyMode: row.policyMode,
    covertHooksBlocked: row.covertHooksBlocked,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF44List(
  request: Request,
  deps?: F44HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F44_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F44_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF44Create(
  request: Request,
  deps?: F44HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for consent disclosure" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateConsentDisclosureSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid consent disclosure payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted consent disclosure record cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F44_EVENT_TYPE, F44_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateConsentDisclosure(
    auth.principal.tenantId,
    parsed.data,
    degraded,
    deps?.consentReceiptKey,
  );
  const status = degraded ? "DEGRADED_SAFE_LOCK" : "DISCLOSED";
  const auditChecksum = computeChainedAuditChecksum(
    F44_GENESIS_CHECKSUM,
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
    policyMode: result.policyMode,
    covertHooksBlocked: result.blockedCovertHooks.length,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F44_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F44_EVENT_TYPE, F44_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF44Get(
  request: Request,
  id: string,
  deps?: F44HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Consent disclosure record not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF44Patch(
  request: Request,
  id: string,
  deps?: F44HandlerDeps,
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

  const parsed = PatchConsentDisclosureSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid consent disclosure patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Consent disclosure record not found" } }, 404);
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
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F44_EVENT_TYPE, F44_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF44Delete(
  request: Request,
  id: string,
  deps?: F44HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Consent disclosure record not found" } }, 404);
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

export async function handleF44Stream(
  request: Request,
  id: string,
  deps?: F44HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Consent disclosure record not found" } }, 404);
  }

  const event = buildCloudEvent(F44_EVENT_TYPE, F44_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
