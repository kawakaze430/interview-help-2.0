import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { TelemetrySloRow } from "@/lib/prod/batch03-repositories";

import {
  evaluateTelemetrySloWindow,
  F11_FEATURE_CODE,
  handleF11Create,
  handleF11Delete,
  handleF11Get,
  handleF11List,
  handleF11Patch,
  handleF11Stream,
} from "./f11-telemetry-slo";

const TEST_HMAC = new Uint8Array(32).fill(11);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, TelemetrySloRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    TelemetrySloRow,
    { readonly serviceName: string; readonly retainedTraceCount: number }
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
    async create(input: CreateStateInput & { serviceName: string; retainedTraceCount: number }) {
      const now = new Date();
      const row: TelemetrySloRow = {
        id: `f11-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        serviceName: input.serviceName,
        retainedTraceCount: input.retainedTraceCount,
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
      input: UpdateStateInput & { serviceName?: string; retainedTraceCount?: number },
    ) {
      const r = rows.get(input.id);
      if (!r || r.tenantId !== input.tenantId || r.deletedAt !== null || r.version !== input.expectedVersion) {
        return null;
      }
      const next: TelemetrySloRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        serviceName: input.serviceName ?? r.serviceName,
        retainedTraceCount: input.retainedTraceCount ?? r.retainedTraceCount,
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

describe("R06-F11 Telemetry, Error & Usage Metering Hook", () => {
  it("preserves 100% of error, high-latency, and cost-anomaly traces under <1.5% CPU overhead", () => {
    const res = evaluateTelemetrySloWindow(
      {
        serviceName: "dossier-api",
        windowMinutes: 5,
        headSampleRate: 0,
        highLatencyThresholdMs: 400,
        costAnomalyThresholdUsd: 0.25,
        cpuOverheadBudgetPct: 1.5,
        spans: [
          { traceId: "t1", operation: "POST /score", durationMs: 120, status: "error", tokenCostUsd: 0.01 },
          { traceId: "t2", operation: "POST /tailor", durationMs: 950, status: "ok", tokenCostUsd: 0.02 },
          { traceId: "t3", operation: "POST /router", durationMs: 80, status: "ok", tokenCostUsd: 0.75 },
          { traceId: "t4", operation: "GET /health", durationMs: 5, status: "ok", tokenCostUsd: 0 },
        ],
        simulateDegraded: false,
      },
      false,
    );
    expect(res.retainedErrorCount).toBe(1);
    expect(res.retainedHighLatencyCount).toBe(1);
    expect(res.retainedCostAnomalyCount).toBe(1);
    expect(res.retainedTraceCount).toBe(3);
    expect(res.droppedTraceCount).toBe(1);
    expect(res.cpuBudgetCompliant).toBe(true);
    expect(res.estimatedCpuOverheadPct).toBeLessThan(1.5);
  });

  it("enforces fail-closed auth, rejects spoofed headers, and blocks viewer writes", async () => {
    const { deps, makeAuth } = createHarness();
    const unauth = await handleF11List(
      new Request("https://app.test/api/v2/prod/telemetry-slo", {
        headers: { "x-tenant-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerWrite = await handleF11Create(
      new Request("https://app.test/api/v2/prod/telemetry-slo", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({
          serviceName: "api",
          spans: [{ traceId: "t1", operation: "get", durationMs: 10, status: "ok" }],
        }),
      }),
      deps,
    );
    expect(viewerWrite.status).toBe(403);
  });

  it("handles full CRUD, idempotency, optimistic locking, soft-delete resurrection block, immutable ledger, and SSE", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);
    const payload = {
      serviceName: "dossier-web",
      spans: [
        { traceId: "t1", operation: "GET /dossiers", durationMs: 42, status: "ok", tokenCostUsd: 0.01 },
        { traceId: "t2", operation: "POST /score", durationMs: 700, status: "error", tokenCostUsd: 0.4 },
      ],
    };

    const c1 = await handleF11Create(
      new Request("https://app.test/api/v2/prod/telemetry-slo", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f11-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as { id: string };

    const replay = await handleF11Create(
      new Request("https://app.test/api/v2/prod/telemetry-slo", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f11-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF11Create(
      new Request("https://app.test/api/v2/prod/telemetry-slo", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f11-1", ...authA },
        body: JSON.stringify({ ...payload, serviceName: "different-service" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF11Get(
      new Request(`https://app.test/api/v2/prod/telemetry-slo/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    const pOk = await handleF11Patch(
      new Request(`https://app.test/api/v2/prod/telemetry-slo/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, highLatencyThresholdMs: 300 }),
      }),
      created.id,
      deps,
    );
    expect(pOk.status).toBe(200);

    const pStale = await handleF11Patch(
      new Request(`https://app.test/api/v2/prod/telemetry-slo/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, highLatencyThresholdMs: 250 }),
      }),
      created.id,
      deps,
    );
    expect(pStale.status).toBe(409);

    const sse = await handleF11Stream(
      new Request(`https://app.test/api/v2/prod/telemetry-slo/${created.id}/stream`, { headers: authA }),
      created.id,
      deps,
    );
    expect(sse.status).toBe(200);
    expect(await sse.text()).toContain("com.vitatalent.r06.r07_telemetry_error_usage_metering_hook.v1");

    const del = await handleF11Delete(
      new Request(`https://app.test/api/v2/prod/telemetry-slo/${created.id}`, { method: "DELETE", headers: authA }),
      created.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F11_FEATURE_CODE)).toBe(1);

    const resurrect = await handleF11Create(
      new Request("https://app.test/api/v2/prod/telemetry-slo", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f11-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limits and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);
    const ok = await handleF11Create(
      new Request("https://app.test/api/v2/prod/telemetry-slo", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          serviceName: "api",
          simulateDegraded: true,
          spans: [{ traceId: "t1", operation: "get", durationMs: 20, status: "ok" }],
        }),
      }),
      deps,
    );
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { degradedFallbackUsed: boolean; latencyMs: number };
    expect(body.degradedFallbackUsed).toBe(true);
    expect(body.latencyMs).toBeLessThan(500);

    const limited = await handleF11List(
      new Request("https://app.test/api/v2/prod/telemetry-slo", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
