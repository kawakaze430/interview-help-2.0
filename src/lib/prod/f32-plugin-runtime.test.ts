import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { InstalledExtensionRow } from "@/lib/prod/batch07-repositories";
import {
  evaluatePluginSandbox,
  handleF32Create,
  handleF32Delete,
  handleF32Get,
  handleF32List,
  handleF32Patch,
  handleF32Stream,
  verifyPluginManifest,
} from "@/lib/prod/f32-plugin-runtime";

const TEST_HMAC = new Uint8Array(32).fill(32);
const TEST_MANIFEST_KEY = new Uint8Array(32).fill(23);

function makeAuthDeps(role: "owner" | "admin" | "member" | "viewer" = "owner", tenantId = "tenant-a") {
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
  InstalledExtensionRow,
  { readonly pluginSlug: string; readonly capabilityCount: number }
> {
  const store = new Map<string, InstalledExtensionRow>();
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
      input: CreateStateInput & { readonly pluginSlug: string; readonly capabilityCount: number },
    ) {
      const row: InstalledExtensionRow = {
        id: `f32-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        pluginSlug: input.pluginSlug,
        capabilityCount: input.capabilityCount,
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
      input: UpdateStateInput & { readonly pluginSlug?: string; readonly capabilityCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: InstalledExtensionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        pluginSlug: input.pluginSlug ?? row.pluginSlug,
        capabilityCount: input.capabilityCount ?? row.capabilityCount,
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
  pluginSlug: "ats-keyword-enricher",
  semver: "1.2.0",
  capabilities: ["hook:resume.enrich", "storage:kv.read", "net:egress.allowlisted"] as ("hook:resume.enrich" | "storage:kv.read" | "net:egress.allowlisted")[],
  maxMemoryMb: 64,
  timeoutMs: 50,
  simulateDegraded: false,
};

describe("R06-F32 Sandboxed Plugin & Marketplace Hook Runtime", () => {
  it("signs capability manifests with HMAC-SHA256, verifies in constant time, and strips unsafe caps when degraded", () => {
    const evalNormal = evaluatePluginSandbox("tenant-a", VALID_PAYLOAD, false, TEST_MANIFEST_KEY);
    expect(evalNormal.coldStartSlaMet).toBe(true);
    expect(evalNormal.capabilityCount).toBe(3);
    expect(
      verifyPluginManifest(
        "tenant-a",
        VALID_PAYLOAD.pluginSlug,
        VALID_PAYLOAD.semver,
        evalNormal.grantedCapabilities,
        evalNormal.manifestSignatureHex,
        TEST_MANIFEST_KEY,
      ),
    ).toBe(true);
    expect(
      verifyPluginManifest(
        "tenant-b",
        VALID_PAYLOAD.pluginSlug,
        VALID_PAYLOAD.semver,
        evalNormal.grantedCapabilities,
        evalNormal.manifestSignatureHex,
        TEST_MANIFEST_KEY,
      ),
    ).toBe(false);

    const evalDegraded = evaluatePluginSandbox("tenant-a", VALID_PAYLOAD, true, TEST_MANIFEST_KEY);
    expect(evalDegraded.grantedCapabilities).not.toContain("net:egress.allowlisted");
    expect(evalDegraded.maxMemoryMb).toBeLessThanOrEqual(32);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF32List(new Request("https://app.test/api/v2/prod/plugin-runtime"), {
      repo,
      usageLedger: makeFakeLedger(),
      authDeps: {
        getSessionFn: async () => null,
        findApiKeyByHash: async () => null,
        findSessionMembership: async () => null,
        getBearerSigningKey: () => TEST_HMAC,
      },
    });
    expect(unauth.status).toBe(401);

    const forbidden = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member"), manifestKey: TEST_MANIFEST_KEY },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pluginSlug: "BAD SLUG", semver: "v1", capabilities: ["root:exec"] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), manifestKey: TEST_MANIFEST_KEY },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
      manifestKey: TEST_MANIFEST_KEY,
    };

    const created = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f32" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; event: { specversion: string } };
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f32" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f32" },
        body: JSON.stringify({ ...VALID_PAYLOAD, semver: "2.0.0" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF32Patch(
      new Request(`https://app.test/api/v2/prod/plugin-runtime/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "SUSPENDED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF32Stream(
      new Request(`https://app.test/api/v2/prod/plugin-runtime/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF32Get(
      new Request(`https://app.test/api/v2/prod/plugin-runtime/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF32Delete(
      new Request(`https://app.test/api/v2/prod/plugin-runtime/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([3]);

    const resurrect = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f32" },
        body: JSON.stringify({ ...VALID_PAYLOAD, semver: "3.0.0" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded sandbox fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
      manifestKey: TEST_MANIFEST_KEY,
    };

    const first = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_SANDBOX");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF32Create(
      new Request("https://app.test/api/v2/prod/plugin-runtime", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
