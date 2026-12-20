import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { BehavioralRedFlagAuditRow } from "@/lib/prod/batch13-repositories";
import {
  analyzeBehavioralRedFlags,
  F65_EVENT_TYPE,
  handleF65Create,
  handleF65Delete,
  handleF65Get,
  handleF65List,
  handleF65Patch,
  handleF65Stream,
  RED_FLAG_CLASSES,
  type BehavioralRedFlagResult,
} from "@/lib/prod/f65-behavioral-red-flag";

const TEST_HMAC = new Uint8Array(32).fill(65);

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
  BehavioralRedFlagAuditRow,
  { readonly flaggedCount: number; readonly iToWeRatioPct: number }
> {
  const store = new Map<string, BehavioralRedFlagAuditRow>();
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
      input: CreateStateInput & { readonly flaggedCount: number; readonly iToWeRatioPct: number },
    ) {
      const row: BehavioralRedFlagAuditRow = {
        id: `f65-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        flaggedCount: input.flaggedCount,
        iToWeRatioPct: input.iToWeRatioPct,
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
      input: UpdateStateInput & { readonly flaggedCount?: number; readonly iToWeRatioPct?: number },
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
      const next: BehavioralRedFlagAuditRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        flaggedCount: input.flaggedCount ?? row.flaggedCount,
        iToWeRatioPct: input.iToWeRatioPct ?? row.iToWeRatioPct,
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

const RED_FLAG_PAYLOAD = {
  transcript:
    "Honestly it was their fault because QA missed the edge case. I had no choice and I was involved in a patch I rushed out, so I fixed my part and I moved on, though we just moved on and never really resolved the conflict.",
  questionPrompt: "Tell me about a time a launch went wrong.",
  roleLevel: "senior" as const,
  simulateDegraded: false,
};

const BALANCED_PAYLOAD = {
  transcript:
    "When checkout p99 latency spiked, I profiled the connection pool while we coordinated a rollback with SRE. Together our team shipped a circuit breaker that reduced p99 latency by 42% and eliminated timeout errors within 3 days.",
  questionPrompt: "Tell me about a high-pressure production incident.",
  roleLevel: "staff" as const,
  simulateDegraded: false,
};

describe("R06-F65 Behavioral Red-Flag & Blame Detector", () => {
  it("detects all 6 red-flag classes, computes I-vs-We ratio, and attaches coaching fixes", () => {
    const res = analyzeBehavioralRedFlags(RED_FLAG_PAYLOAD, false);
    expect(res.flaggedCount).toBeGreaterThanOrEqual(6);
    expect(res.riskLevel).toBe("HIGH");
    expect(res.hasMetricOutcome).toBe(false);
    expect(res.iToWeRatioPct).toBeGreaterThanOrEqual(80);
    for (const cls of RED_FLAG_CLASSES) {
      expect(res.classesDetected).toContain(cls);
    }
    for (const finding of res.findings) {
      expect(finding.span.length).toBeGreaterThan(0);
      expect(finding.coachingFix.length).toBeGreaterThan(10);
    }

    const clean = analyzeBehavioralRedFlags(BALANCED_PAYLOAD, false);
    expect(clean.flaggedCount).toBe(0);
    expect(clean.hasMetricOutcome).toBe(true);
    expect(clean.riskLevel).toBe("LOW");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF65List(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag"),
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

    const forbidden = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(RED_FLAG_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "short" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f65" },
        body: JSON.stringify(RED_FLAG_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      flaggedCount: number;
      iToWeRatioPct: number;
      result: BehavioralRedFlagResult;
      event: { specversion: string; type: string };
    };
    expect(createdJson.flaggedCount).toBeGreaterThanOrEqual(6);
    expect(createdJson.iToWeRatioPct).toBeGreaterThanOrEqual(80);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F65_EVENT_TYPE);

    const replay = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f65" },
        body: JSON.stringify(RED_FLAG_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f65" },
        body: JSON.stringify(BALANCED_PAYLOAD),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF65Patch(
      new Request(`https://app.test/api/v2/prod/behavioral-red-flag/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF65Patch(
      new Request(`https://app.test/api/v2/prod/behavioral-red-flag/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("REVIEWED");

    const stream = await handleF65Stream(
      new Request(`https://app.test/api/v2/prod/behavioral-red-flag/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF65Get(
      new Request(`https://app.test/api/v2/prod/behavioral-red-flag/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF65Delete(
      new Request(`https://app.test/api/v2/prod/behavioral-red-flag/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f65" },
        body: JSON.stringify(BALANCED_PAYLOAD),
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

    const first = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...RED_FLAG_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      result: BehavioralRedFlagResult;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.analysisMode).toBe("degraded_fallback");

    const limited = await handleF65Create(
      new Request("https://app.test/api/v2/prod/behavioral-red-flag", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(BALANCED_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
