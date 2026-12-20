import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { DesktopSyncStateRow } from "@/lib/prod/batch08-repositories";
import {
  F39_DEGRADED_SLA_MS,
  F39_EVENT_TYPE,
  handleF39Create,
  handleF39Delete,
  handleF39Get,
  handleF39List,
  handleF39Patch,
  handleF39Stream,
  reconcileDesktopVaultSync,
} from "@/lib/prod/f39-standalone-desktop";

const TEST_HMAC = new Uint8Array(32).fill(39);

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
      issuedAt: new Date("2026-12-19T00:00:00Z"),
      expiresAt: new Date("2026-12-26T00:00:00Z"),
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
  DesktopSyncStateRow,
  { readonly deviceId: string; readonly lastSeq: number }
> {
  const store = new Map<string, DesktopSyncStateRow>();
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
    async create(input: CreateStateInput & { readonly deviceId: string; readonly lastSeq: number }) {
      const row: DesktopSyncStateRow = {
        id: `f39-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        deviceId: input.deviceId,
        lastSeq: input.lastSeq,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: new Date("2026-12-19T00:00:00Z"),
        updatedAt: new Date("2026-12-19T00:00:00Z"),
      };
      store.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { readonly deviceId?: string; readonly lastSeq?: number },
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
      const next: DesktopSyncStateRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        deviceId: input.deviceId ?? row.deviceId,
        lastSeq: input.lastSeq ?? row.lastSeq,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: row.version + 1,
        updatedAt: new Date("2026-12-19T00:01:00Z"),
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
  deviceId: "macbook-pro-m3-01",
  cursorSeq: 10,
  deltaOps: [
    { opId: "op-1", entityId: "cand-1", baseSeq: 10, opType: "UPSERT" as const },
    { opId: "op-2", entityId: "cand-2", baseSeq: 11, opType: "PATCH" as const },
    { opId: "op-1", entityId: "cand-1", baseSeq: 10, opType: "UPSERT" as const },
  ],
  airGapped: false,
  telemetry: {
    coldLaunchMs: 840,
    idleRamMb: 124,
    sqlcipherEnabled: true,
    tauriVersion: "2.1.0",
  },
  simulateDegraded: false,
};

describe("R06-F39 Standalone Desktop Application (COL-22 contracts.desktop.shell.v1)", () => {
  it("reconciles delta cursors deterministically, deduplicates ops, detects conflict-diffs, supports air-gapped mode, and validates telemetry SLAs", () => {
    const clean = reconcileDesktopVaultSync("tenant-a", VALID_PAYLOAD, false);
    expect(clean.deduplicatedOpsCount).toBe(2);
    expect(clean.duplicateOpsDropped).toBe(1);
    expect(clean.conflictCount).toBe(0);
    expect(clean.reconciledCursorSeq).toBe(12);
    expect(clean.outboundFlushAllowed).toBe(true);
    expect(clean.coldLaunchSlaMet).toBe(true);
    expect(clean.idleRamSlaMet).toBe(true);
    expect(clean.telemetrySlaMet).toBe(true);
    expect(clean.vaultDigestSha256).toMatch(/^[a-f0-9]{64}$/);

    const conflicted = reconcileDesktopVaultSync(
      "tenant-a",
      {
        ...VALID_PAYLOAD,
        deltaOps: [
          { opId: "op-10", entityId: "cand-9", baseSeq: 5, opType: "UPSERT" },
          { opId: "op-11", entityId: "cand-9", baseSeq: 7, opType: "PATCH" },
        ],
      },
      false,
    );
    expect(conflicted.conflictCount).toBe(1);
    expect(conflicted.conflicts[0]?.reason).toBe("DIVERGENT_BASE_SEQ");
    expect(conflicted.outboundFlushAllowed).toBe(false);

    const airGapped = reconcileDesktopVaultSync(
      "tenant-a",
      {
        ...VALID_PAYLOAD,
        airGapped: true,
        telemetry: {
          coldLaunchMs: 1800,
          idleRamMb: 210,
          sqlcipherEnabled: true,
          tauriVersion: "2.1.0",
        },
      },
      false,
    );
    expect(airGapped.airGapped).toBe(true);
    expect(airGapped.outboundFlushAllowed).toBe(false);
    expect(airGapped.coldLaunchSlaMet).toBe(false);
    expect(airGapped.idleRamSlaMet).toBe(false);
    expect(airGapped.telemetrySlaMet).toBe(false);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF39List(
      new Request("https://app.test/api/v2/prod/standalone-desktop"),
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

    const forbidden = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member"), hmacKey: TEST_HMAC },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: "x", cursorSeq: -5 }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC },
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
    };

    const created = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f39" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("SYNCED");
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F39_EVENT_TYPE);

    const replay = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f39" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f39" },
        body: JSON.stringify({ ...VALID_PAYLOAD, cursorSeq: 99 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF39Patch(
      new Request(`https://app.test/api/v2/prod/standalone-desktop/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, airGapped: true }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF39Patch(
      new Request(`https://app.test/api/v2/prod/standalone-desktop/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, airGapped: true }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { status: string; version: number };
    expect(patchedJson.status).toBe("AIR_GAPPED");
    expect(patchedJson.version).toBe(2);

    const stream = await handleF39Stream(
      new Request(`https://app.test/api/v2/prod/standalone-desktop/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF39Get(
      new Request(`https://app.test/api/v2/prod/standalone-desktop/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const crossTenantCreate = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-cross" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetTenantId: "tenant-other" }),
      }),
      deps,
    );
    expect(crossTenantCreate.status).toBe(404);

    const del = await handleF39Delete(
      new Request(`https://app.test/api/v2/prod/standalone-desktop/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    const delJson = (await del.json()) as { usageRefunded: boolean };
    expect(delJson.usageRefunded).toBe(false);
    expect(usageLedger.entries).toEqual([2]);

    // Soft delete check must return 404 BEFORE payloadHash 409
    const resurrect = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f39" },
        body: JSON.stringify({ ...VALID_PAYLOAD, cursorSeq: 777 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms local-only fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_LOCAL_ONLY");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(F39_DEGRADED_SLA_MS);

    const limited = await handleF39Create(
      new Request("https://app.test/api/v2/prod/standalone-desktop", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
