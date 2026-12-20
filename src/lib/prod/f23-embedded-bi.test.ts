import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ReportScheduleRow } from "@/lib/prod/batch05-repositories";
import {
  F23_CONTRACT_ID,
  F23_EVENT_TYPE,
  handleF23Create,
  handleF23Delete,
  handleF23Get,
  handleF23List,
  handleF23Patch,
  handleF23Stream,
  mintEmbedJwt,
  verifyEmbedJwt,
} from "@/lib/prod/f23-embedded-bi";

const TEST_HMAC = new Uint8Array(32).fill(23);
const TEST_EMBED_KEY = new Uint8Array(32).fill(37);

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
  ReportScheduleRow,
  { readonly dashboardId: string; readonly tokenTtlSeconds: number }
> {
  const store = new Map<string, ReportScheduleRow>();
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
      input: CreateStateInput & { readonly dashboardId: string; readonly tokenTtlSeconds: number },
    ) {
      const row: ReportScheduleRow = {
        id: `f23-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        dashboardId: input.dashboardId,
        tokenTtlSeconds: input.tokenTtlSeconds,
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
      input: UpdateStateInput & { readonly dashboardId?: string; readonly tokenTtlSeconds?: number },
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
      const next: ReportScheduleRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        dashboardId: input.dashboardId ?? row.dashboardId,
        tokenTtlSeconds: input.tokenTtlSeconds ?? row.tokenTtlSeconds,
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
  dashboardId: "exec-hiring-velocity-q4",
  tokenTtlSeconds: 300,
  scope: "bi:embed:read",
  audience: "executive-portal",
  widgets: [
    {
      widgetId: "w-time-to-hire",
      title: "Time to Hire (days)",
      widgetType: "kpi_card" as const,
      metricKey: "tth_days",
      values: [14, 18, 22, 16, 20],
      targetValue: 20,
    },
    {
      widgetId: "w-offer-accept",
      title: "Offer Acceptance (%)",
      widgetType: "trend_line" as const,
      metricKey: "offer_accept_pct",
      values: [78, 82, 85, 80, 90],
      targetValue: 85,
    },
  ],
};

describe("R06-F23 R37 Embedded Analytics & Executive Dashboards (OWN-15)", () => {
  it("mints and verifies HS256 embed JWTs and rejects tampered, expired, or cross-tenant tokens", () => {
    const baseNow = 1_797_552_000;
    const minted = mintEmbedJwt({
      tenantId: "tenant-a",
      actorId: "user-1",
      dashboardId: "exec-hiring-velocity-q4",
      ttlSeconds: 300,
      nowSec: baseNow,
      hmacKey: TEST_EMBED_KEY,
    });

    const verified = verifyEmbedJwt(minted.token, {
      expectedTenantId: "tenant-a",
      expectedDashboardId: "exec-hiring-velocity-q4",
      nowSec: baseNow + 100,
      hmacKey: TEST_EMBED_KEY,
    });
    expect(verified.valid).toBe(true);
    expect(verified.claims?.contract).toBe(F23_CONTRACT_ID);
    expect(verified.claims?.tenantId).toBe("tenant-a");

    const parts = minted.token.split(".");
    const tamperedSig = parts[2].slice(0, -1) + (parts[2].endsWith("A") ? "B" : "A");
    const tampered = verifyEmbedJwt(`${parts[0]}.${parts[1]}.${tamperedSig}`, {
      expectedTenantId: "tenant-a",
      nowSec: baseNow + 10,
      hmacKey: TEST_EMBED_KEY,
    });
    expect(tampered.valid).toBe(false);
    expect(tampered.reason).toBe("INVALID_SIGNATURE");

    const expired = verifyEmbedJwt(minted.token, {
      expectedTenantId: "tenant-a",
      nowSec: baseNow + 301,
      hmacKey: TEST_EMBED_KEY,
    });
    expect(expired.valid).toBe(false);
    expect(expired.reason).toBe("TOKEN_EXPIRED");

    const wrongTenant = verifyEmbedJwt(minted.token, {
      expectedTenantId: "tenant-b",
      nowSec: baseNow + 10,
      hmacKey: TEST_EMBED_KEY,
    });
    expect(wrongTenant.valid).toBe(false);
    expect(wrongTenant.reason).toBe("TENANT_MISMATCH");

    expect(() =>
      mintEmbedJwt({
        tenantId: "tenant-a",
        actorId: "user-1",
        dashboardId: "dash-1",
        ttlSeconds: 30,
        nowSec: baseNow,
        hmacKey: TEST_EMBED_KEY,
      }),
    ).toThrow(RangeError);
    expect(() =>
      mintEmbedJwt({
        tenantId: "tenant-a",
        actorId: "user-1",
        dashboardId: "dash-1",
        ttlSeconds: 1200,
        nowSec: baseNow,
        hmacKey: TEST_EMBED_KEY,
      }),
    ).toThrow(RangeError);
  });

  it("enforces fail-closed auth 401/403, rejects spoofed headers, and enforces Zod 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF23List(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        headers: {
          "x-user-id": "admin-spoof",
          "x-role": "owner",
        },
      }),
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

    const forbidden = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-role": "owner",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, tokenTtlSeconds: 10 }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, ledger, CloudEvents 1.0, and SSE", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const nowSec = 1_797_552_000;
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner", "tenant-a"),
      hmacKey: TEST_HMAC,
      embedJwtKey: TEST_EMBED_KEY,
      nowSec: () => nowSec,
    };

    const created = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f23",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      tenantId: string;
      version: number;
      result: {
        contractId: string;
        embedJwt: string;
        p95RenderMs: number;
        slaCompliant: boolean;
        widgetCount: number;
      };
      event: { specversion: string; type: string };
    };
    expect(createdJson.tenantId).toBe("tenant-a");
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F23_EVENT_TYPE);
    expect(createdJson.result.contractId).toBe(F23_CONTRACT_ID);
    expect(createdJson.result.widgetCount).toBe(2);
    expect(createdJson.result.p95RenderMs).toBeLessThan(250);
    expect(createdJson.result.slaCompliant).toBe(true);

    const jwtCheck = verifyEmbedJwt(createdJson.result.embedJwt, {
      expectedTenantId: "tenant-a",
      expectedDashboardId: VALID_PAYLOAD.dashboardId,
      nowSec: nowSec + 5,
      hmacKey: TEST_EMBED_KEY,
    });
    expect(jwtCheck.valid).toBe(true);

    const crossTenantCreate = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetTenantId: "tenant-b" }),
      }),
      deps,
    );
    expect(crossTenantCreate.status).toBe(404);

    const replay = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f23" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f23" },
        body: JSON.stringify({ ...VALID_PAYLOAD, dashboardId: "other-dashboard" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF23Patch(
      new Request(`https://app.test/api/v2/prod/embedded-bi/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVOKED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF23Patch(
      new Request(`https://app.test/api/v2/prod/embedded-bi/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, tokenTtlSeconds: 600, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; tokenTtlSeconds: number };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.tokenTtlSeconds).toBe(600);

    const stream = await handleF23Stream(
      new Request(`https://app.test/api/v2/prod/embedded-bi/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const streamText = await stream.text();
    expect(streamText).toContain(`event: ${F23_EVENT_TYPE}`);

    const idor = await handleF23Get(
      new Request(`https://app.test/api/v2/prod/embedded-bi/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF23Delete(
      new Request(`https://app.test/api/v2/prod/embedded-bi/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    const delJson = (await del.json()) as { usageRefunded: boolean };
    expect(delJson.usageRefunded).toBe(false);
    expect(usageLedger.entries.length).toBe(1);
    expect(usageLedger.entries[0]).toBe(2);

    const resurrect = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f23" },
        body: JSON.stringify({ ...VALID_PAYLOAD, dashboardId: "mutated-dashboard" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
      embedJwtKey: TEST_EMBED_KEY,
    };

    const first = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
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
    expect(json.status).toBe("DEGRADED_ACTIVE");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF23Create(
      new Request("https://app.test/api/v2/prod/embedded-bi", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
