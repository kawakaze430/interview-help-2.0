import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { OpenWeightGpuPlanRow } from "@/lib/prod/batch16-repositories";
import {
  computeOpenWeightGpuPlan,
  F79_EVENT_TYPE,
  handleF79Create,
  handleF79Delete,
  handleF79Get,
  handleF79List,
  handleF79Patch,
  handleF79Stream,
} from "@/lib/prod/f79-open-weight-gpu-strategy";

const TEST_HMAC = new Uint8Array(32).fill(79);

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
  OpenWeightGpuPlanRow,
  { readonly estimatedVramGb: number; readonly estimatedRunCostUsd: number }
> {
  const store = new Map<string, OpenWeightGpuPlanRow>();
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
      input: CreateStateInput & {
        readonly estimatedVramGb: number;
        readonly estimatedRunCostUsd: number;
      },
    ) {
      const row: OpenWeightGpuPlanRow = {
        id: `f79-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        estimatedVramGb: input.estimatedVramGb,
        estimatedRunCostUsd: input.estimatedRunCostUsd,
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
      input: UpdateStateInput & {
        readonly estimatedVramGb?: number;
        readonly estimatedRunCostUsd?: number;
      },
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
      const next: OpenWeightGpuPlanRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        estimatedVramGb: input.estimatedVramGb ?? row.estimatedVramGb,
        estimatedRunCostUsd: input.estimatedRunCostUsd ?? row.estimatedRunCostUsd,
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
  modelFamily: "Qwen2.5-7B" as const,
  method: "QLORA_4BIT" as const,
  datasetTokensMillions: 25,
  targetGpuTier: "L4_24GB" as const,
  epochs: 2,
  sequenceLength: 4096,
  batchSize: 4,
  planLabel: "Interview Coach QLoRA Plan",
  simulateDegraded: false,
};

describe("R06-F79 Open-Weight AI Model Research & GPU/Fine-Tuning Strategy", () => {
  it("sizes QLoRA lower than LoRA BF16 and Full BF16 with deterministic SHA-256 plan digest", () => {
    const qlora = computeOpenWeightGpuPlan(VALID_PAYLOAD, false);
    const loraBf16 = computeOpenWeightGpuPlan({ ...VALID_PAYLOAD, method: "LORA_BF16" }, false);
    const fullBf16 = computeOpenWeightGpuPlan(
      { ...VALID_PAYLOAD, method: "FULL_BF16", targetGpuTier: "A100_80GB" },
      false,
    );

    expect(qlora.fitsSingleGpu).toBe(true);
    expect(qlora.estimatedVramGb).toBeLessThan(loraBf16.estimatedVramGb);
    expect(loraBf16.estimatedVramGb).toBeLessThan(fullBf16.estimatedVramGb);
    expect(fullBf16.fitsSingleGpu).toBe(false);
    expect(fullBf16.recommendedGpuCount).toBeGreaterThan(1);
    expect(qlora.planDigestSha256).toHaveLength(64);
    expect(qlora.estimatedRunCostUsd).toBeGreaterThan(0);
    expect(qlora.recommendedQuantization).toBe("AWQ_4BIT_INT4");
  });

  it("enforces fail-closed auth 401/403 and strict Zod 400 validation", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF79List(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy"),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: {
          getSessionFn: async () => null,
          findApiKeyByHash: async () => null,
          findSessionMembership: async () => null,
          getBearerSigningKey: () => TEST_HMAC,
        },
      },
    );
    expect(unauth.status).toBe(401);

    const forbidden = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, modelFamily: "Unknown-999B" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable usage ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f79" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      estimatedVramGb: number;
      estimatedRunCostUsd: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.estimatedVramGb).toBeGreaterThan(0);
    expect(createdJson.estimatedRunCostUsd).toBeGreaterThan(0);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F79_EVENT_TYPE);

    const replay = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f79" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f79" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetGpuTier: "H100_80GB" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patched = await handleF79Patch(
      new Request(`https://app.test/api/v2/prod/open-weight-gpu-strategy/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: 1,
          status: "APPROVED",
          targetGpuTier: "A100_80GB",
        }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      status: string;
      version: number;
      result: { targetGpuTier: string; fitsSingleGpu: boolean };
    };
    expect(patchedJson.status).toBe("APPROVED");
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.result.targetGpuTier).toBe("A100_80GB");
    expect(patchedJson.result.fitsSingleGpu).toBe(true);

    const staleLock = await handleF79Patch(
      new Request(`https://app.test/api/v2/prod/open-weight-gpu-strategy/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "PLANNED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(staleLock.status).toBe(409);

    const stream = await handleF79Stream(
      new Request(`https://app.test/api/v2/prod/open-weight-gpu-strategy/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF79Get(
      new Request(`https://app.test/api/v2/prod/open-weight-gpu-strategy/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF79Delete(
      new Request(`https://app.test/api/v2/prod/open-weight-gpu-strategy/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f79" },
        body: JSON.stringify({ ...VALID_PAYLOAD, planLabel: "Resurrection Attempt" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f79-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF79Create(
      new Request("https://app.test/api/v2/prod/open-weight-gpu-strategy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f79-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
