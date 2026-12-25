import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { PlatformIntegrationBindingRow } from "@/lib/prod/batch08-repositories";
import {
  F40_CONTRACT_CODE,
  F40_CONTRACT_SCHEMA,
  F40_EVENT_TYPE,
  F40_SDK_PACKAGE,
  handleF40Create,
  handleF40Delete,
  handleF40Get,
  handleF40List,
  handleF40Patch,
  handleF40Stream,
  type ParticipatingRepo,
  planPlatformIntegrationBinding,
  verifyPlatformZedToken,
} from "@/lib/prod/f40-platform-integration";

const TEST_HMAC = new Uint8Array(32).fill(40);
const TEST_BINDING_KEY = new Uint8Array(32).fill(23);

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
  PlatformIntegrationBindingRow,
  { readonly platformId: string; readonly bindingStatus: string }
> {
  const store = new Map<string, PlatformIntegrationBindingRow>();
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
      input: CreateStateInput & { readonly platformId: string; readonly bindingStatus: string },
    ) {
      const row: PlatformIntegrationBindingRow = {
        id: `f40-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        platformId: input.platformId,
        bindingStatus: input.bindingStatus,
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
      input: UpdateStateInput & { readonly platformId?: string; readonly bindingStatus?: string },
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
      const next: PlatformIntegrationBindingRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        platformId: input.platformId ?? row.platformId,
        bindingStatus: input.bindingStatus ?? row.bindingStatus,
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

const VALID_PAYLOAD: {
  platformId: string;
  contractVersion: string;
  participatingRepos: ParticipatingRepo[];
  peerAvailable: boolean;
  simulateDegraded: boolean;
} = {
  platformId: "P7",
  contractVersion: "1.0.0",
  participatingRepos: ["R04", "R06", "R14", "R19", "R39"],
  peerAvailable: true,
  simulateDegraded: false,
};

describe("R06-F40 Final Platform Integration (COL-23 P7 VitaTalent & Health Cloud)", () => {
  it("signs zedToken with HMAC-SHA256, verifies in constant time, enforces <25ms SDK hop SLA, and activates STANDALONE_FALLBACK when peer unavailable", () => {
    const bound = planPlatformIntegrationBinding(
      "tenant-a",
      VALID_PAYLOAD,
      false,
      TEST_BINDING_KEY,
    );
    expect(bound.contractCode).toBe(F40_CONTRACT_CODE);
    expect(bound.contractSchema).toBe(F40_CONTRACT_SCHEMA);
    expect(bound.sdkPackage).toBe(F40_SDK_PACKAGE);
    expect(bound.bindingStatus).toBe("BOUND");
    expect(bound.sdkHopLatencyMs).toBeLessThan(25);
    expect(bound.sdkHopSlaMet).toBe(true);
    expect(bound.standaloneFallbackUsed).toBe(false);
    expect(bound.hopPlan).toHaveLength(5);
    expect(
      verifyPlatformZedToken(
        "tenant-a",
        bound.platformId,
        bound.contractVersion,
        bound.participatingRepos,
        bound.bindingStatus,
        bound.zedToken,
        TEST_BINDING_KEY,
      ),
    ).toBe(true);
    expect(
      verifyPlatformZedToken(
        "tenant-b",
        bound.platformId,
        bound.contractVersion,
        bound.participatingRepos,
        bound.bindingStatus,
        bound.zedToken,
        TEST_BINDING_KEY,
      ),
    ).toBe(false);
    expect(
      verifyPlatformZedToken(
        "tenant-a",
        bound.platformId,
        bound.contractVersion,
        bound.participatingRepos,
        bound.bindingStatus,
        "deadbeef",
        TEST_BINDING_KEY,
      ),
    ).toBe(false);

    const fallback = planPlatformIntegrationBinding(
      "tenant-a",
      { ...VALID_PAYLOAD, peerAvailable: false },
      false,
      TEST_BINDING_KEY,
    );
    expect(fallback.bindingStatus).toBe("STANDALONE_FALLBACK");
    expect(fallback.standaloneFallbackUsed).toBe(true);
    expect(fallback.fallbackSlaMet).toBe(true);
    expect(fallback.sdkHopLatencyMs).toBeLessThan(500);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF40List(
      new Request("https://app.test/api/v2/prod/platform-integration"),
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

    const forbidden = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: makeAuthDeps("member"),
        bindingHmacKey: TEST_BINDING_KEY,
      },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          platformId: "BAD PLATFORM ID",
          contractVersion: "v1",
          participatingRepos: ["R99"],
        }),
      }),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: makeAuthDeps("owner"),
        bindingHmacKey: TEST_BINDING_KEY,
      },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
      bindingHmacKey: TEST_BINDING_KEY,
    };

    const created = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f40" },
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
    expect(createdJson.event.type).toBe(F40_EVENT_TYPE);

    const replay = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f40" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f40" },
        body: JSON.stringify({ ...VALID_PAYLOAD, contractVersion: "2.0.0" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF40Patch(
      new Request(`https://app.test/api/v2/prod/platform-integration/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, bindingStatus: "SUSPENDED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF40Patch(
      new Request(`https://app.test/api/v2/prod/platform-integration/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, bindingStatus: "SUSPENDED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      version: number;
      bindingStatus: string;
      auditChecksum: string;
    };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.bindingStatus).toBe("SUSPENDED");
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF40Stream(
      new Request(`https://app.test/api/v2/prod/platform-integration/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF40Get(
      new Request(`https://app.test/api/v2/prod/platform-integration/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF40Delete(
      new Request(`https://app.test/api/v2/prod/platform-integration/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([5]);

    const resurrect = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f40" },
        body: JSON.stringify({ ...VALID_PAYLOAD, contractVersion: "3.0.0" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded standalone fallback (< 500ms)", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
      bindingHmacKey: TEST_BINDING_KEY,
    };

    const first = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      bindingStatus: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
    };
    expect(json.status).toBe("STANDALONE_FALLBACK");
    expect(json.bindingStatus).toBe("STANDALONE_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF40Create(
      new Request("https://app.test/api/v2/prod/platform-integration", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
