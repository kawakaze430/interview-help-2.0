import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { AsyncVideoBoothRow } from "@/lib/prod/batch15-repositories";
import {
  evaluateAsyncVideoBooth,
  F73_EVENT_TYPE,
  handleF73Create,
  handleF73Delete,
  handleF73Get,
  handleF73List,
  handleF73Patch,
  handleF73Stream,
} from "@/lib/prod/f73-async-video-booth";

const TEST_HMAC = crypto.getRandomValues(new Uint8Array(32));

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
  AsyncVideoBoothRow,
  {
    readonly prepSeconds: number;
    readonly recordSeconds: number;
    readonly rubricScorePct: number;
  }
> {
  const store = new Map<string, AsyncVideoBoothRow>();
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
        readonly prepSeconds: number;
        readonly recordSeconds: number;
        readonly rubricScorePct: number;
      },
    ) {
      const row: AsyncVideoBoothRow = {
        id: `f73-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        prepSeconds: input.prepSeconds,
        recordSeconds: input.recordSeconds,
        rubricScorePct: input.rubricScorePct,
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
        readonly prepSeconds?: number;
        readonly recordSeconds?: number;
        readonly rubricScorePct?: number;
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
      const next: AsyncVideoBoothRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        prepSeconds: input.prepSeconds ?? row.prepSeconds,
        recordSeconds: input.recordSeconds ?? row.recordSeconds,
        rubricScorePct: input.rubricScorePct ?? row.rubricScorePct,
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
  promptText: "Tell me about a time you resolved a critical production outage under tight pressure.",
  prepSeconds: 30,
  recordSeconds: 120,
  singleTakeEnforced: true as const,
  actualDurationSec: 95,
  transcript:
    "In our previous situation our checkout API spiked to 500ms latency. My task was to restore stability quickly. First I designed and implemented a Redis caching layer and led the rollback plan. As a result error rates dropped 98% and we saved $120k per day with latency down to 45ms.",
  simulateDegraded: false,
};

describe("R06-F73 Async One-Way Video Screen Booth", () => {
  it("evaluates 30s prep / 2m single-take recording with playback rubric digest", () => {
    const res = evaluateAsyncVideoBooth(VALID_PAYLOAD, false);
    expect(res.prepSeconds).toBe(30);
    expect(res.recordSeconds).toBe(120);
    expect(res.withinTimeLimit).toBe(true);
    expect(res.rubricScorePct).toBeGreaterThan(70);
    expect(res.rubric.quantifiedMetricCount).toBeGreaterThanOrEqual(3);
    expect(res.playbackRubricDigestSha256).toMatch(/^[a-f0-9]{64}$/);

    const overtime = evaluateAsyncVideoBooth({ ...VALID_PAYLOAD, actualDurationSec: 135 }, false);
    expect(overtime.withinTimeLimit).toBe(false);
    expect(overtime.rubric.pacingScorePct).toBeLessThan(res.rubric.pacingScorePct);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF73List(
      new Request("https://app.test/api/v2/prod/async-video-booth"),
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

    const forbidden = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, singleTakeEnforced: false }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f73" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      prepSeconds: number;
      recordSeconds: number;
      rubricScorePct: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("RECORDED");
    expect(createdJson.prepSeconds).toBe(30);
    expect(createdJson.recordSeconds).toBe(120);
    expect(createdJson.rubricScorePct).toBeGreaterThan(0);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F73_EVENT_TYPE);

    const replay = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f73" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f73" },
        body: JSON.stringify({ ...VALID_PAYLOAD, actualDurationSec: 60 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF73Patch(
      new Request(`https://app.test/api/v2/prod/async-video-booth/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF73Patch(
      new Request(`https://app.test/api/v2/prod/async-video-booth/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);

    const stream = await handleF73Stream(
      new Request(`https://app.test/api/v2/prod/async-video-booth/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF73Get(
      new Request(`https://app.test/api/v2/prod/async-video-booth/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF73Delete(
      new Request(`https://app.test/api/v2/prod/async-video-booth/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f73" },
        body: JSON.stringify({ ...VALID_PAYLOAD, actualDurationSec: 50 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF73Create(
      new Request("https://app.test/api/v2/prod/async-video-booth", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("counts non-Latin words and keeps punctuation out of the pacing score", () => {
  const r = evaluateAsyncVideoBooth({ ...VALID_PAYLOAD, transcript: "हमने आज 50 users जोड़े।" }, false);
  expect(r.rubric.wordsCount).toBe(5);
});
