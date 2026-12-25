import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { BilingualSwitchDrillRow } from "@/lib/prod/batch14-repositories";
import {
  evaluateBilingualSwitchDrill,
  F70_EVENT_TYPE,
  handleF70Create,
  handleF70Delete,
  handleF70Get,
  handleF70List,
  handleF70Patch,
  handleF70Stream,
} from "@/lib/prod/f70-bilingual-switch-drill";

const TEST_HMAC = new Uint8Array(32).fill(70);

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
  BilingualSwitchDrillRow,
  {
    readonly primaryLocale: string;
    readonly secondaryLocale: string;
    readonly switchLatencyMs: number;
  }
> {
  const store = new Map<string, BilingualSwitchDrillRow>();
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
        readonly primaryLocale: string;
        readonly secondaryLocale: string;
        readonly switchLatencyMs: number;
      },
    ) {
      const row: BilingualSwitchDrillRow = {
        id: `f70-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        primaryLocale: input.primaryLocale,
        secondaryLocale: input.secondaryLocale,
        switchLatencyMs: input.switchLatencyMs,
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
        readonly primaryLocale?: string;
        readonly secondaryLocale?: string;
        readonly switchLatencyMs?: number;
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
      const next: BilingualSwitchDrillRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        primaryLocale: input.primaryLocale ?? row.primaryLocale,
        secondaryLocale: input.secondaryLocale ?? row.secondaryLocale,
        switchLatencyMs: input.switchLatencyMs ?? row.switchLatencyMs,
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
  sessionTitle: "Backend Architecture Bilingual Drill",
  primaryLocale: "en-US" as const,
  secondaryLocale: "hi-IN" as const,
  turns: [
    {
      locale: "en-US" as const,
      utterance: "Walk me through how you handle backpressure in a distributed queue.",
    },
    {
      locale: "hi-IN" as const,
      utterance: "Hum token bucket aur bounded queue se traffic ko control karte hain.",
    },
    {
      locale: "en-US" as const,
      utterance: "How do you measure tail latency during a regional failover event?",
    },
    {
      locale: "hi-IN" as const,
      utterance: "Hum p99 latency ko real-time metrics aur tracing se monitor karte hain.",
    },
  ],
  simulateDegraded: false,
};

describe("R06-F70 Bilingual Code-Switch Interview Drill", () => {
  it("detects mid-session code switches within <1s SLA and emits SHA-256 manifest", () => {
    const res = evaluateBilingualSwitchDrill(VALID_PAYLOAD, false);
    expect(res.turnCount).toBe(4);
    expect(res.switchCount).toBe(3);
    expect(res.withinSwitchSla).toBe(true);
    expect(res.switchLatencyMs).toBeLessThan(1000);
    expect(res.fluencyConsistencyScore).toBeGreaterThanOrEqual(70);
    expect(res.localeDistribution["en-US"]).toBe(2);
    expect(res.localeDistribution["hi-IN"]).toBe(2);
    expect(res.transitions).toHaveLength(3);
    expect(res.sessionManifestSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF70List(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill"),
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

    const forbidden = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionTitle: "Invalid",
          primaryLocale: "en-US",
          secondaryLocale: "en-US",
          turns: [],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f70" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      primaryLocale: string;
      secondaryLocale: string;
      switchLatencyMs: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("COMPLETED");
    expect(createdJson.primaryLocale).toBe("en-US");
    expect(createdJson.secondaryLocale).toBe("hi-IN");
    expect(createdJson.switchLatencyMs).toBeLessThan(1000);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F70_EVENT_TYPE);

    const replay = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f70" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f70" },
        body: JSON.stringify({ ...VALID_PAYLOAD, secondaryLocale: "de-DE" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF70Patch(
      new Request(`https://app.test/api/v2/prod/bilingual-switch-drill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF70Patch(
      new Request(`https://app.test/api/v2/prod/bilingual-switch-drill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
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
    expect(patchedJson.status).toBe("REVIEWED");
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF70Stream(
      new Request(`https://app.test/api/v2/prod/bilingual-switch-drill/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF70Get(
      new Request(`https://app.test/api/v2/prod/bilingual-switch-drill/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF70Delete(
      new Request(`https://app.test/api/v2/prod/bilingual-switch-drill/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f70" },
        body: JSON.stringify({ ...VALID_PAYLOAD, secondaryLocale: "ja-JP" }),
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

    const first = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF70Create(
      new Request("https://app.test/api/v2/prod/bilingual-switch-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
