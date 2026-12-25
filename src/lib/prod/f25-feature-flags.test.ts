import { describe, expect, it } from "vitest";

import { sha256Hex, TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ExperimentAssignmentRow } from "@/lib/prod/batch05-repositories";
import {
  computeStickyBucketBps,
  evaluateFeatureFlag,
  F25_DEGRADED_SLA_MS,
  F25_EVENT_TYPE,
  F25_LOCAL_EVAL_SLA_MS,
  handleF25Create,
  handleF25Delete,
  handleF25Get,
  handleF25List,
  handleF25Patch,
  handleF25Stream,
} from "@/lib/prod/f25-feature-flags";

const TEST_HMAC = new Uint8Array(32).fill(25);

function makeAuthDeps(
  role: "owner" | "admin" | "member" | "viewer" = "owner",
  tenantId = "tenant-a",
) {
  return {
    getSessionFn: async () => ({
      userId: "user-1",
      role: "user",
      email: "user@example.com",
      persistent: false,
      issuedAt: new Date("2026-12-18T00:00:00Z"),
      expiresAt: new Date("2026-12-25T00:00:00Z"),
    }),
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => ({
      actorId: "user-1",
      tenantId,
      roles: [role],
      permissions: ["prod:read", "prod:write"],
      status: "active" as const,
    }),
    getBearerSigningKey: () => TEST_HMAC,
  };
}

function makeFakeRepo(): FeatureStateRepository<
  ExperimentAssignmentRow,
  { readonly flagKey: string; readonly assignedVariant: string }
> {
  const store = new Map<string, ExperimentAssignmentRow>();
  let seq = 1;
  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const row of store.values()) {
        if (row.tenantId === tenantId && row.idempotencyKey === idempotencyKey) return row;
      }
      return null;
    },
    async findById(tenantId, id) {
      const row = store.get(id);
      if (!row || row.tenantId !== tenantId || row.deletedAt !== null) return null;
      return row;
    },
    async list(tenantId) {
      return [...store.values()].filter((r) => r.tenantId === tenantId && r.deletedAt === null);
    },
    async create(
      input: CreateStateInput & { readonly flagKey: string; readonly assignedVariant: string },
    ) {
      const row: ExperimentAssignmentRow = {
        id: `f25-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        flagKey: input.flagKey,
        assignedVariant: input.assignedVariant,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: new Date("2026-12-18T00:00:00Z"),
        updatedAt: new Date("2026-12-18T00:00:00Z"),
      };
      store.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { readonly flagKey?: string; readonly assignedVariant?: string },
    ) {
      const row = store.get(input.id);
      if (
        !row ||
        row.tenantId !== input.tenantId ||
        row.deletedAt !== null ||
        row.version !== input.expectedVersion
      ) {
        return null;
      }
      const next: ExperimentAssignmentRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        flagKey: input.flagKey ?? row.flagKey,
        assignedVariant: input.assignedVariant ?? row.assignedVariant,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: row.version + 1,
        updatedAt: new Date("2026-12-18T00:01:00Z"),
      };
      store.set(row.id, next);
      return next;
    },
    async softDelete(tenantId, id) {
      const row = store.get(id);
      if (!row || row.tenantId !== tenantId || row.deletedAt !== null) return false;
      store.set(id, { ...row, deletedAt: new Date(), status: "ARCHIVED" });
      return true;
    },
  };
}

function makeFakeLedger(): ProdUsageLedgerRepository & { readonly entries: number[] } {
  const entries: number[] = [];
  return {
    entries,
    async recordUsage(input) {
      entries.push(input.unitsConsumed);
    },
    async sumUsage() {
      return entries.reduce((a, b) => a + b, 0);
    },
  };
}

const VALID_PAYLOAD = {
  flagKey: "interview.realtime.hints_v2",
  subjectId: "candidate-42",
  variants: [
    { key: "control", weightBps: 5000 },
    { key: "treatment", weightBps: 5000 },
  ],
  fallbackVariant: "control",
  rolloutPctBps: 10_000,
  killSwitchEnabled: false,
  allowlistTenantIds: [] as string[],
  simulateDegraded: false,
};

describe("R06-F25 R16 Feature Flags & Controlled Rollout SDK (OWN-14)", () => {
  it("computes deterministic SHA-256 sticky bucketing within 0..9999 and < 2ms local SLA", () => {
    const expectedBucket =
      Number.parseInt(
        sha256Hex("tenant-a:interview.realtime.hints_v2:candidate-42").slice(0, 8),
        16,
      ) % 10_000;
    const bucketA = computeStickyBucketBps(
      "tenant-a",
      "interview.realtime.hints_v2",
      "candidate-42",
    );
    const bucketB = computeStickyBucketBps(
      "tenant-a",
      "interview.realtime.hints_v2",
      "candidate-42",
    );
    expect(bucketA).toBe(expectedBucket);
    expect(bucketA).toBe(bucketB);
    expect(bucketA).toBeGreaterThanOrEqual(0);
    expect(bucketA).toBeLessThan(10_000);

    const evalA = evaluateFeatureFlag("tenant-a", VALID_PAYLOAD, false);
    const evalB = evaluateFeatureFlag("tenant-a", VALID_PAYLOAD, false);
    expect(evalA.assignedVariant).toBe(evalB.assignedVariant);
    expect(evalA.bucketBps).toBe(expectedBucket);
    expect(evalB.evaluationLatencyMs).toBeLessThan(F25_LOCAL_EVAL_SLA_MS);
    expect(evalB.localSlaCompliant).toBe(true);
    expect(evalA.ownerId).toBe("OWN-14");
    expect(evalA.contractRef).toBe("contracts.telemetry.otel.v1");
  });

  it("enforces kill-switch and tenant allowlist overrides deterministically", () => {
    const allowlisted = evaluateFeatureFlag(
      "tenant-vip",
      {
        ...VALID_PAYLOAD,
        allowlistTenantIds: ["tenant-vip"],
        allowlistVariant: "treatment",
        rolloutPctBps: 0,
      },
      false,
    );
    expect(allowlisted.assignedVariant).toBe("treatment");
    expect(allowlisted.reason).toBe("TENANT_ALLOWLIST");
    expect(allowlisted.allowlistMatched).toBe(true);

    const killed = evaluateFeatureFlag(
      "tenant-vip",
      {
        ...VALID_PAYLOAD,
        allowlistTenantIds: ["tenant-vip"],
        allowlistVariant: "treatment",
        killSwitchEnabled: true,
      },
      false,
    );
    expect(killed.assignedVariant).toBe("control");
    expect(killed.reason).toBe("KILL_SWITCH");
    expect(killed.killSwitchEnabled).toBe(true);
  });

  it("enforces fail-closed auth 401/403, spoofed header rejection, and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauthDeps = {
      getSessionFn: async () => null,
      findApiKeyByHash: async () => null,
      findSessionMembership: async () => null,
      getBearerSigningKey: () => TEST_HMAC,
    };

    const unauth = await handleF25List(
      new Request("https://app.test/api/v2/prod/feature-flags"),
      { repo, usageLedger: makeFakeLedger(), authDeps: unauthDeps },
    );
    expect(unauth.status).toBe(401);

    const spoofed = await handleF25List(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        headers: {
          "x-tenant-id": "tenant-evil",
          "x-user-id": "admin-spoof",
          "x-role": "owner",
        },
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: unauthDeps },
    );
    expect(spoofed.status).toBe(401);

    const forbidden = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const badWeights = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          variants: [
            { key: "control", weightBps: 7000 },
            { key: "treatment", weightBps: 4000 },
          ],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(badWeights.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete 404 resurrection blocked, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f25" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F25_EVENT_TYPE);
    expect(createdJson.version).toBe(1);

    const replay = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f25" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f25" },
        body: JSON.stringify({ ...VALID_PAYLOAD, subjectId: "candidate-99" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF25Patch(
      new Request(`https://app.test/api/v2/prod/feature-flags/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, killSwitchEnabled: true }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF25Patch(
      new Request(`https://app.test/api/v2/prod/feature-flags/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, killSwitchEnabled: true }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      version: number;
      status: string;
      auditChecksum: string;
    };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("KILL_SWITCHED");
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF25Stream(
      new Request(`https://app.test/api/v2/prod/feature-flags/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await stream.text();
    expect(sseBody).toContain(F25_EVENT_TYPE);

    const idor = await handleF25Get(
      new Request(`https://app.test/api/v2/prod/feature-flags/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF25Delete(
      new Request(`https://app.test/api/v2/prod/feature-flags/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries.length).toBe(1);

    const resurrect = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f25" },
        body: JSON.stringify({ ...VALID_PAYLOAD, subjectId: "mutated-subject" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limit (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f25-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
      result: { reason: string };
    };
    expect(json.status).toBe("DEGRADED_ACTIVE");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.reason).toBe("DEGRADED_FALLBACK");
    expect(json.latencyMs).toBeLessThan(F25_DEGRADED_SLA_MS);

    const limited = await handleF25Create(
      new Request("https://app.test/api/v2/prod/feature-flags", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f25-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
