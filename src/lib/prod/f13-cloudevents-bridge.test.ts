import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CloudEventOutboxRow } from "@/lib/prod/batch03-repositories";

import {
  type CreateCloudEventBridgeInput,
  F13_CONTRACT_ID,
  F13_ENQUEUE_SLA_MS,
  F13_EVENT_TYPE,
  F13_FEATURE_CODE,
  handleF13Create,
  handleF13Delete,
  handleF13Get,
  handleF13List,
  handleF13Patch,
  handleF13Stream,
  type OutboxDispatchPlan,
  planOutboxDispatch,
  signWebhookPayload,
  validateCloudEventEnvelope,
  validateWebhookTargetUrl,
  verifyWebhookSignature,
} from "./f13-cloudevents-bridge";

const TEST_HMAC = new Uint8Array(32).fill(53);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, CloudEventOutboxRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    CloudEventOutboxRow,
    { readonly eventType: string; readonly dispatchAttempt: number }
  > = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const r of rows.values()) {
        if (r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) return r;
      }
      return null;
    },
    async findById(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return null;
      return r;
    },
    async list(tenantId) {
      return Array.from(rows.values()).filter((r) => r.tenantId === tenantId && r.deletedAt === null);
    },
    async create(input: CreateStateInput & { eventType: string; dispatchAttempt: number }) {
      const now = new Date();
      const row: CloudEventOutboxRow = {
        id: `f13-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        eventType: input.eventType,
        dispatchAttempt: input.dispatchAttempt,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { eventType?: string; dispatchAttempt?: number },
    ) {
      const r = rows.get(input.id);
      if (!r || r.tenantId !== input.tenantId || r.deletedAt !== null || r.version !== input.expectedVersion) {
        return null;
      }
      const next: CloudEventOutboxRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        eventType: input.eventType ?? r.eventType,
        dispatchAttempt: input.dispatchAttempt ?? r.dispatchAttempt,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        version: r.version + 1,
        updatedAt: new Date(),
      };
      rows.set(next.id, next);
      return next;
    },
    async softDelete(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return false;
      rows.set(id, { ...r, deletedAt: new Date(), status: "ARCHIVED" });
      return true;
    },
  };

  const usageLedger: ProdUsageLedgerRepository = {
    async recordUsage(u) {
      usage.push({ tenantId: u.tenantId, featureCode: u.featureCode, unitsConsumed: u.unitsConsumed });
    },
    async sumUsage(tenantId, featureCode) {
      return usage
        .filter((u) => u.tenantId === tenantId && u.featureCode === featureCode)
        .reduce((acc, u) => acc + u.unitsConsumed, 0);
    },
  };

  const authDeps: ProdAuthDeps = {
    getSessionFn: async () => null,
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => null,
    getBearerSigningKey: () => TEST_HMAC,
  };

  const makeAuth = (tenantId: string, actorId: string, roles: readonly ProdRole[]) => ({
    authorization: `Bearer ${signProdBearerToken({ tenantId, actorId, roles, exp: Math.floor(Date.now() / 1000) + 300 }, TEST_HMAC)}`,
  });

  return {
    deps: {
      repo,
      usageLedger,
      authDeps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0),
      hmacKey: TEST_HMAC,
    },
    usageLedger,
    makeAuth,
  };
}

function makeValidPayload(overrides?: Partial<CreateCloudEventBridgeInput>): CreateCloudEventBridgeInput {
  return {
    workflowId: "wf-interview-pipeline-01",
    webhookTargetUrl: "https://hooks.partner.example.com/v1/cloudevents",
    envelope: {
      specversion: "1.0",
      id: "evt-001",
      source: "/workflows/interview-pipeline",
      type: "com.vitatalent.workflow.step.completed.v1",
      subject: "candidate-42",
      datacontenttype: "application/json",
      data: { step: "technical_screen", passed: true },
    },
    maxAttempts: 3,
    dispatchAttempt: 0,
    baseBackoffMs: 1_000,
    deliverySucceeded: false,
    simulateDegraded: false,
    ...overrides,
  };
}

describe("R06-F13 R03 CloudEvents & Durable Workflow Bridge (OWN-05)", () => {
  it("validates CloudEvents 1.0 envelopes, signs webhooks with HMAC-SHA256, and verifies with timingSafeEqual", () => {
    const validEnv = validateCloudEventEnvelope({
      specversion: "1.0",
      source: "/workflows/core",
      type: "com.vitatalent.workflow.started.v1",
      subject: "run-99",
      datacontenttype: "application/json",
      data: { runId: "run-99" },
    });
    expect(validEnv.ok).toBe(true);

    const invalidEnv = validateCloudEventEnvelope({
      specversion: "0.3",
      source: "/workflows/core",
      type: "bad type!",
      subject: "run-99",
      data: {},
    });
    expect(invalidEnv.ok).toBe(false);

    const payload = JSON.stringify({ event: "workflow.completed", id: "evt-1" });
    const nowSec = 1_750_000_000;
    const signed = signWebhookPayload(payload, TEST_HMAC, nowSec);
    expect(signed.header).toContain(`t=${nowSec},v1=`);

    expect(verifyWebhookSignature(payload, signed.header, TEST_HMAC, 300, nowSec + 10).valid).toBe(true);
    expect(verifyWebhookSignature(`${payload}!`, signed.header, TEST_HMAC, 300, nowSec + 10).valid).toBe(false);
    expect(
      verifyWebhookSignature(payload, signed.header, new Uint8Array(32).fill(9), 300, nowSec + 10).valid,
    ).toBe(false);
    expect(verifyWebhookSignature(payload, "invalid-header", TEST_HMAC, 300, nowSec).valid).toBe(false);
    expect(verifyWebhookSignature(payload, signed.header, TEST_HMAC, 60, nowSec + 500).valid).toBe(false);
  });

  it("plans deterministic retry backoff schedule and transitions outbox events to DLQ after maxAttempts", () => {
    const baseInput = makeValidPayload({ maxAttempts: 3, dispatchAttempt: 1 });
    const retryPlanA = planOutboxDispatch(baseInput, "hooks.partner.example.com", false, TEST_HMAC);
    const retryPlanB = planOutboxDispatch(baseInput, "hooks.partner.example.com", false, TEST_HMAC);

    expect(retryPlanA.contractId).toBe(F13_CONTRACT_ID);
    expect(retryPlanA.signatureVerified).toBe(true);
    expect(retryPlanA.queueState).toBe("RETRY_SCHEDULED");
    expect(retryPlanA.deadLettered).toBe(false);
    expect(retryPlanA.retryScheduleMs).toEqual(retryPlanB.retryScheduleMs);
    expect(retryPlanA.retryScheduleMs).toHaveLength(3);
    expect(retryPlanA.retryScheduleMs[1]).toBeGreaterThan(retryPlanA.retryScheduleMs[0] ?? 0);
    expect(retryPlanA.enqueueSlaMs).toBe(F13_ENQUEUE_SLA_MS);

    const dlqPlan = planOutboxDispatch(
      makeValidPayload({ maxAttempts: 3, dispatchAttempt: 3 }),
      "hooks.partner.example.com",
      false,
      TEST_HMAC,
    );
    expect(dlqPlan.queueState).toBe("DEAD_LETTER");
    expect(dlqPlan.deadLettered).toBe(true);
    expect(dlqPlan.dlqReason).toContain("maxAttempts (3)");
    expect(dlqPlan.nextRetryDelayMs).toBeNull();
  });

  it("blocks SSRF private, loopback, metadata, and invalid webhook target URLs (400)", async () => {
    expect(validateWebhookTargetUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateWebhookTargetUrl("http://127.0.0.1:8080/hook").ok).toBe(false);
    expect(validateWebhookTargetUrl("http://localhost:3000/hook").ok).toBe(false);
    expect(validateWebhookTargetUrl("http://10.0.0.8/internal").ok).toBe(false);
    expect(validateWebhookTargetUrl("http://[::1]:9000/hook").ok).toBe(false);
    expect(validateWebhookTargetUrl("file:///etc/hosts").ok).toBe(false);
    expect(validateWebhookTargetUrl("https://hooks.partner.example.com/events").ok).toBe(true);

    const { deps, makeAuth } = createHarness();
    const auth = makeAuth("tenant-ssrf", "actor-ssrf", ["member"]);
    const blocked = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(makeValidPayload({ webhookTargetUrl: "http://169.254.169.254/latest/meta-data" })),
      }),
      deps,
    );
    expect(blocked.status).toBe(400);
    const body = (await blocked.json()) as { error: { code: string } };
    expect(body.error.code).toBe("SSRF_BLOCKED");
  });

  it("enforces fail-closed auth (401/403), rejects spoofed headers, and validates Zod payloads (400)", async () => {
    const { deps, makeAuth } = createHarness();
    const unauth = await handleF13List(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        headers: { "x-tenant-id": "spoof", "x-actor-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerCreate = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify(makeValidPayload()),
      }),
      deps,
    );
    expect(viewerCreate.status).toBe(403);

    const crossTenantWrite = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify(makeValidPayload({ targetTenantId: "t2" })),
      }),
      deps,
    );
    expect(crossTenantWrite.status).toBe(403);

    const badZod = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({ workflowId: "", webhookTargetUrl: "not-a-url" }),
      }),
      deps,
    );
    expect(badZod.status).toBe(400);
  });

  it("supports full CRUD lifecycle: 201 create, 200 idempotent replay, 409 conflict, 200 PATCH + DLQ, 409 stale lock, IDOR 404, SSE, 200 DELETE, 404 resurrection blocked, immutable ledger", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);

    const payload = makeValidPayload();

    const c1 = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f13-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      version: number;
      auditChecksum: string;
      latencyMs: number;
      event: { specversion: string; type: string };
    };
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F13_EVENT_TYPE);
    expect(created.latencyMs).toBeLessThan(F13_ENQUEUE_SLA_MS);

    const replay = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f13-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f13-1", ...authA },
        body: JSON.stringify(makeValidPayload({ workflowId: "wf-mutated-payload" })),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idorGet = await handleF13Get(
      new Request(`https://app.test/api/v2/prod/cloudevents-bridge/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idorGet.status).toBe(404);

    const patchToDlq = await handleF13Patch(
      new Request(`https://app.test/api/v2/prod/cloudevents-bridge/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, dispatchAttempt: 3 }),
      }),
      created.id,
      deps,
    );
    expect(patchToDlq.status).toBe(200);
    const patched = (await patchToDlq.json()) as {
      version: number;
      status: string;
      auditChecksum: string;
      result: OutboxDispatchPlan;
    };
    expect(patched.version).toBe(2);
    expect(patched.status).toBe("DEAD_LETTER");
    expect(patched.result.deadLettered).toBe(true);
    expect(patched.auditChecksum).not.toBe(created.auditChecksum);

    const patchStale = await handleF13Patch(
      new Request(`https://app.test/api/v2/prod/cloudevents-bridge/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, dispatchAttempt: 2 }),
      }),
      created.id,
      deps,
    );
    expect(patchStale.status).toBe(409);

    const streamRes = await handleF13Stream(
      new Request(`https://app.test/api/v2/prod/cloudevents-bridge/${created.id}/stream`, { headers: authA }),
      created.id,
      deps,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await streamRes.text();
    expect(sseText).toContain(F13_EVENT_TYPE);
    expect(sseText).toContain("OUTBOX_ENQUEUED");

    const delRes = await handleF13Delete(
      new Request(`https://app.test/api/v2/prod/cloudevents-bridge/${created.id}`, {
        method: "DELETE",
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(delRes.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F13_FEATURE_CODE)).toBe(1);

    const resurrectSame = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f13-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrectSame.status).toBe(404);

    const resurrectDifferent = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f13-1", ...authA },
        body: JSON.stringify(makeValidPayload({ workflowId: "wf-resurrect-attempt" })),
      }),
      deps,
    );
    expect(resurrectDifferent.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limiting and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);

    const first = await handleF13Create(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(makeValidPayload({ simulateDegraded: true })),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
    };
    expect(firstBody.degradedFallbackUsed).toBe(true);
    expect(firstBody.status).toBe("DEGRADED_QUEUED");
    expect(firstBody.latencyMs).toBeLessThan(500);

    const limited = await handleF13List(
      new Request("https://app.test/api/v2/prod/cloudevents-bridge", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
