import "server-only";

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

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
  canonicalJson,
  type CloudEventEnvelope,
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
  type CloudEventOutboxRow,
  PrismaCloudEventOutboxRepository,
} from "@/lib/prod/batch03-repositories";

export const F13_FEATURE_CODE = "R06-F13";
export const F13_CONTRACT_ID = "contracts.workflow.cloudevents.v1";
export const F13_OWNER_CODE = "OWN-05";
export const F13_EVENT_TYPE = "com.vitatalent.r06.r03_cloudevents_durable_workflow_bridge.v1";
export const F13_EVENT_SOURCE = "/api/v2/prod/cloudevents-bridge";
export const F13_ENQUEUE_SLA_MS = 50;
const F13_GENESIS_CHECKSUM = "0".repeat(64);
const F13_MAX_BACKOFF_MS = 300_000;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const CloudEventInputSchema = z.object({
  specversion: z.literal("1.0"),
  id: z.string().trim().min(1).max(128).optional(),
  source: z.string().trim().min(1).max(256),
  type: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .regex(/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i, "Event type must be a valid reverse-DNS identifier."),
  subject: z.string().trim().min(1).max(200),
  time: z.string().datetime().optional(),
  datacontenttype: z.literal("application/json").default("application/json"),
  data: z.record(z.string(), z.unknown()),
});

export const CreateCloudEventBridgeSchema = z.object({
  workflowId: z.string().trim().min(1).max(128),
  webhookTargetUrl: z.string().trim().url().max(2048),
  envelope: CloudEventInputSchema,
  maxAttempts: z.number().int().min(1).max(15).default(5),
  dispatchAttempt: z.number().int().min(0).max(15).default(0),
  baseBackoffMs: z.number().int().min(100).max(60_000).default(1_000),
  deliverySucceeded: z.boolean().default(false),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCloudEventBridgeSchema = z.object({
  expectedVersion: z.number().int().min(1),
  webhookTargetUrl: z.string().trim().url().max(2048).optional(),
  dispatchAttempt: z.number().int().min(0).max(15).optional(),
  maxAttempts: z.number().int().min(1).max(15).optional(),
  baseBackoffMs: z.number().int().min(100).max(60_000).optional(),
  deliverySucceeded: z.boolean().optional(),
  status: z
    .enum(["PENDING_DISPATCH", "RETRY_SCHEDULED", "DELIVERED", "DEAD_LETTER", "DEGRADED_QUEUED"])
    .optional(),
});

export type CreateCloudEventBridgeInput = z.infer<typeof CreateCloudEventBridgeSchema>;

export type OutboxQueueState =
  | "PENDING_DISPATCH"
  | "RETRY_SCHEDULED"
  | "DELIVERED"
  | "DEAD_LETTER"
  | "DEGRADED_QUEUED";

export interface WebhookSignatureResult {
  readonly algorithm: "HMAC-SHA256";
  readonly timestampSec: number;
  readonly signature: string;
  readonly header: string;
}

export interface WebhookVerificationResult {
  readonly valid: boolean;
  readonly reason?: string;
}

export interface OutboxDispatchPlan {
  readonly contractId: string;
  readonly ownerCode: string;
  readonly workflowId: string;
  readonly targetDomain: string;
  readonly webhookTargetUrl: string;
  readonly envelope: CloudEventEnvelope<Record<string, unknown>>;
  readonly envelopeValid: boolean;
  readonly webhookSignature: WebhookSignatureResult;
  readonly signatureVerified: boolean;
  readonly dispatchAttempt: number;
  readonly maxAttempts: number;
  readonly queueState: OutboxQueueState;
  readonly deadLettered: boolean;
  readonly dlqReason: string | null;
  readonly nextRetryDelayMs: number | null;
  readonly retryScheduleMs: readonly number[];
  readonly pollingIntervalMs: number;
  readonly enqueueSlaMs: number;
  readonly degradedFallbackUsed: boolean;
}

export interface F13HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CloudEventOutboxRow,
    { readonly eventType: string; readonly dispatchAttempt: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function isPrivateOrForbiddenHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".local") ||
    lower === "metadata.google.internal" ||
    lower === "169.254.169.254" ||
    lower === "0.0.0.0"
  ) {
    return true;
  }

  const normalizedIp = lower.startsWith("::ffff:") ? lower.slice(7) : lower;
  const ipType = isIP(normalizedIp);
  if (ipType === 4) {
    const parts = normalizedIp.split(".").map((n) => Number(n));
    const [a = 0, b = 0] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (ipType === 6) {
    if (
      normalizedIp === "::1" ||
      normalizedIp === "::" ||
      normalizedIp.startsWith("fe80:") ||
      normalizedIp.startsWith("fc") ||
      normalizedIp.startsWith("fd")
    ) {
      return true;
    }
  }
  return false;
}

export function validateWebhookTargetUrl(
  rawUrl: string,
): { ok: true; domain: string; normalizedUrl: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid webhook target URL format." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "Only http/https webhook target URLs are permitted." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "SSRF blocked: embedded credentials in webhook URLs are forbidden." };
  }
  if (isPrivateOrForbiddenHost(parsed.hostname)) {
    return { ok: false, reason: "SSRF blocked: private, loopback, or metadata hosts are forbidden." };
  }
  return { ok: true, domain: parsed.hostname.toLowerCase(), normalizedUrl: parsed.toString() };
}

export function validateCloudEventEnvelope(
  candidate: unknown,
):
  | { ok: true; envelope: CloudEventEnvelope<Record<string, unknown>> }
  | { ok: false; issues: readonly z.ZodIssue[] } {
  const parsed = CloudEventInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues };
  }
  const d = parsed.data;
  const deterministicId = d.id ?? `ce-${sha256Hex(canonicalJson(d)).slice(0, 24)}`;
  const timestamp = d.time ?? new Date().toISOString();
  return {
    ok: true,
    envelope: {
      specversion: "1.0",
      id: deterministicId,
      source: d.source,
      type: d.type,
      subject: d.subject,
      time: timestamp,
      datacontenttype: "application/json",
      data: d.data,
    },
  };
}

export function signWebhookPayload(
  payload: string,
  secret: string | Uint8Array,
  timestampSec = Math.floor(Date.now() / 1000),
): WebhookSignatureResult {
  const signingInput = `${timestampSec}.${payload}`;
  const signature = createHmac("sha256", secret).update(signingInput, "utf8").digest("hex");
  return {
    algorithm: "HMAC-SHA256",
    timestampSec,
    signature,
    header: `t=${timestampSec},v1=${signature}`,
  };
}

export function verifyWebhookSignature(
  payload: string,
  signatureHeader: string,
  secret: string | Uint8Array,
  maxSkewSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
): WebhookVerificationResult {
  const parts = signatureHeader.split(",").map((p) => p.trim());
  let timestampRaw: string | null = null;
  let signatureRaw: string | null = null;

  for (const part of parts) {
    if (part.startsWith("t=")) {
      timestampRaw = part.slice(2);
    } else if (part.startsWith("v1=")) {
      signatureRaw = part.slice(3);
    }
  }

  if (!timestampRaw || !signatureRaw || !/^\d+$/.test(timestampRaw) || !/^[0-9a-f]{64}$/i.test(signatureRaw)) {
    return { valid: false, reason: "Malformed webhook signature header." };
  }

  const timestampSec = Number(timestampRaw);
  if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > maxSkewSec) {
    return { valid: false, reason: "Webhook signature timestamp outside allowed skew window." };
  }

  const expected = signWebhookPayload(payload, secret, timestampSec).signature;
  const providedBuf = Buffer.from(signatureRaw.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (providedBuf.length !== expectedBuf.length) {
    return { valid: false, reason: "Signature digest length mismatch." };
  }
  const matched = timingSafeEqual(providedBuf, expectedBuf);
  return matched ? { valid: true } : { valid: false, reason: "HMAC-SHA256 signature mismatch." };
}

function computeDeterministicRetryDelayMs(
  eventId: string,
  attemptNumber: number,
  baseBackoffMs: number,
  degraded: boolean,
): number {
  const expFactor = 2 ** Math.min(Math.max(attemptNumber - 1, 0), 10);
  const rawDelay = Math.min(baseBackoffMs * expFactor, F13_MAX_BACKOFF_MS);
  const jitterSeed = parseInt(sha256Hex(`${eventId}:${attemptNumber}`).slice(0, 8), 16);
  const maxJitter = Math.max(1, Math.floor(rawDelay * 0.15));
  const deterministicJitter = jitterSeed % maxJitter;
  const total = Math.min(rawDelay + deterministicJitter, F13_MAX_BACKOFF_MS);
  return degraded ? Math.min(total, 15_000) : total;
}

/**
 * Deterministic transactional outbox polling planner with CloudEvents 1.0 validation,
 * HMAC-SHA256 webhook signing + timingSafeEqual verification, exponential retry backoff,
 * and Dead-Letter Queue (DLQ) transition after `maxAttempts`.
 */
export function planOutboxDispatch(
  input: CreateCloudEventBridgeInput,
  targetDomain: string,
  degraded: boolean,
  hmacKey?: Uint8Array,
): OutboxDispatchPlan {
  const validated = validateCloudEventEnvelope(input.envelope);
  const envelope: CloudEventEnvelope<Record<string, unknown>> = validated.ok
    ? validated.envelope
    : {
        specversion: "1.0",
        id: input.envelope.id ?? `ce-${randomUUID()}`,
        source: input.envelope.source,
        type: input.envelope.type,
        subject: input.envelope.subject,
        time: input.envelope.time ?? new Date().toISOString(),
        datacontenttype: "application/json",
        data: input.envelope.data,
      };

  const signingKey = hmacKey ?? deriveKey("prod-cloudevents-webhook-hmac");
  const canonicalPayload = canonicalJson(envelope);
  const nowSec = Math.floor(Date.now() / 1000);
  const webhookSignature = signWebhookPayload(canonicalPayload, signingKey, nowSec);
  const verification = verifyWebhookSignature(
    canonicalPayload,
    webhookSignature.header,
    signingKey,
    300,
    nowSec,
  );

  const retryScheduleMs: number[] = [];
  for (let attempt = 1; attempt <= input.maxAttempts; attempt += 1) {
    retryScheduleMs.push(
      computeDeterministicRetryDelayMs(envelope.id, attempt, input.baseBackoffMs, degraded),
    );
  }

  let queueState: OutboxQueueState;
  let deadLettered = false;
  let dlqReason: string | null = null;
  let nextRetryDelayMs: number | null = null;

  if (input.deliverySucceeded) {
    queueState = "DELIVERED";
  } else if (input.dispatchAttempt >= input.maxAttempts) {
    queueState = "DEAD_LETTER";
    deadLettered = true;
    dlqReason = `Exceeded maxAttempts (${input.maxAttempts}) without downstream 2xx acknowledgement.`;
  } else if (degraded) {
    queueState = "DEGRADED_QUEUED";
    nextRetryDelayMs = retryScheduleMs[Math.min(input.dispatchAttempt, retryScheduleMs.length - 1)] ?? input.baseBackoffMs;
  } else if (input.dispatchAttempt === 0) {
    queueState = "PENDING_DISPATCH";
    nextRetryDelayMs = 0;
  } else {
    queueState = "RETRY_SCHEDULED";
    nextRetryDelayMs = retryScheduleMs[Math.min(input.dispatchAttempt, retryScheduleMs.length - 1)] ?? input.baseBackoffMs;
  }

  return {
    contractId: F13_CONTRACT_ID,
    ownerCode: F13_OWNER_CODE,
    workflowId: input.workflowId,
    targetDomain,
    webhookTargetUrl: input.webhookTargetUrl,
    envelope,
    envelopeValid: validated.ok,
    webhookSignature,
    signatureVerified: verification.valid,
    dispatchAttempt: input.dispatchAttempt,
    maxAttempts: input.maxAttempts,
    queueState,
    deadLettered,
    dlqReason,
    nextRetryDelayMs,
    retryScheduleMs,
    pollingIntervalMs: degraded ? 5_000 : 1_000,
    enqueueSlaMs: F13_ENQUEUE_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F13HandlerDeps) {
  return deps?.repo ?? new PrismaCloudEventOutboxRepository();
}

function getLedger(deps?: F13HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F13HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CloudEventOutboxRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    eventType: row.eventType,
    dispatchAttempt: row.dispatchAttempt,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF13List(request: Request, deps?: F13HandlerDeps): Promise<NextResponse> {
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
  const usageUnitsTotal = await getLedger(deps).sumUsage(auth.principal.tenantId, F13_FEATURE_CODE);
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

export async function handleF13Create(request: Request, deps?: F13HandlerDeps): Promise<NextResponse> {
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

  const parsed = CreateCloudEventBridgeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid CloudEvents outbox bridge payload.",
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

  const urlCheck = validateWebhookTargetUrl(input.webhookTargetUrl);
  if (!urlCheck.ok) {
    return jsonNoStore({ error: { code: "SSRF_BLOCKED", message: urlCheck.reason } }, 400);
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        { error: { code: "NOT_FOUND", message: "Deleted resource cannot be resurrected via idempotency replay." } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency-Key reused with different payload." } },
        409,
      );
    }
    const event = buildCloudEvent(F13_EVENT_TYPE, F13_EVENT_SOURCE, existing.id, serializeRow(existing));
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
  const plan = planOutboxDispatch(input, urlCheck.domain, degraded, deps?.hmacKey);
  const status = plan.queueState;
  const auditChecksum = computeChainedAuditChecksum(
    F13_GENESIS_CHECKSUM,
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
    eventType: plan.envelope.type,
    dispatchAttempt: plan.dispatchAttempt,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: plan as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F13_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F13_EVENT_TYPE, F13_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF13Get(
  request: Request,
  id: string,
  deps?: F13HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "CloudEvent outbox record not found." } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF13Patch(
  request: Request,
  id: string,
  deps?: F13HandlerDeps,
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

  const parsed = PatchCloudEventBridgeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Invalid PATCH payload.", issues: parsed.error.issues } },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "CloudEvent outbox record not found." } }, 404);
  }

  const prevPayload = (existing.payloadJson ?? {}) as Partial<CreateCloudEventBridgeInput>;
  const targetUrl = parsed.data.webhookTargetUrl ?? prevPayload.webhookTargetUrl ?? "https://webhooks.example.com/events";
  const urlCheck = validateWebhookTargetUrl(targetUrl);
  if (!urlCheck.ok) {
    return jsonNoStore({ error: { code: "SSRF_BLOCKED", message: urlCheck.reason } }, 400);
  }

  const mergedInput: CreateCloudEventBridgeInput = {
    workflowId: prevPayload.workflowId ?? "wf-default",
    webhookTargetUrl: targetUrl,
    envelope: prevPayload.envelope ?? {
      specversion: "1.0",
      source: F13_EVENT_SOURCE,
      type: existing.eventType,
      subject: existing.id,
      datacontenttype: "application/json",
      data: {},
    },
    maxAttempts: parsed.data.maxAttempts ?? prevPayload.maxAttempts ?? 5,
    dispatchAttempt: parsed.data.dispatchAttempt ?? existing.dispatchAttempt,
    baseBackoffMs: parsed.data.baseBackoffMs ?? prevPayload.baseBackoffMs ?? 1_000,
    deliverySucceeded: parsed.data.deliverySucceeded ?? prevPayload.deliverySucceeded ?? false,
    simulateDegraded: prevPayload.simulateDegraded ?? existing.degradedFallbackUsed,
  };

  const plan = planOutboxDispatch(mergedInput, urlCheck.domain, existing.degradedFallbackUsed, deps?.hmacKey);
  const nextStatus = parsed.data.status ?? plan.queueState;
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
    eventType: plan.envelope.type,
    dispatchAttempt: plan.dispatchAttempt,
    payloadJson: mergedInput as unknown as Prisma.InputJsonValue,
    resultJson: plan as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Optimistic lock expectedVersion mismatch." } },
      409,
    );
  }

  const event = buildCloudEvent(F13_EVENT_TYPE, F13_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF13Delete(
  request: Request,
  id: string,
  deps?: F13HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "CloudEvent outbox record not found." } }, 404);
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

export async function handleF13Stream(
  request: Request,
  id: string,
  deps?: F13HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "CloudEvent outbox record not found." } }, 404);
  }

  const events = [
    buildCloudEvent(F13_EVENT_TYPE, F13_EVENT_SOURCE, row.id, {
      stage: "OUTBOX_ENQUEUED",
      contractId: F13_CONTRACT_ID,
      eventType: row.eventType,
      dispatchAttempt: row.dispatchAttempt,
    }),
    buildCloudEvent(F13_EVENT_TYPE, F13_EVENT_SOURCE, row.id, {
      stage: "DISPATCH_PLANNED",
      status: row.status,
      auditChecksum: row.auditChecksum,
      degradedFallbackUsed: row.degradedFallbackUsed,
    }),
  ];
  return createSseResponse(events);
}
