import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { EcosystemFederationLinkRow } from "@/lib/prod/batch08-repositories";
import {
  handleF37Create,
  handleF37Delete,
  handleF37Get,
  handleF37List,
  handleF37Patch,
  handleF37Stream,
  negotiateFederationHandshake,
  verifyFederationHandshake,
} from "@/lib/prod/f37-federated-sharing";

const TEST_HMAC = new Uint8Array(32).fill(37);
const TEST_FED_KEY = new Uint8Array(32).fill(73);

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
  EcosystemFederationLinkRow,
  { readonly partnerOrgId: string; readonly negotiatedCapCount: number }
> {
  const store = new Map<string, EcosystemFederationLinkRow>();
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
      input: CreateStateInput & { readonly partnerOrgId: string; readonly negotiatedCapCount: number },
    ) {
      const row: EcosystemFederationLinkRow = {
        id: `f37-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        partnerOrgId: input.partnerOrgId,
        negotiatedCapCount: input.negotiatedCapCount,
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
      input: UpdateStateInput & { readonly partnerOrgId?: string; readonly negotiatedCapCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: EcosystemFederationLinkRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        partnerOrgId: input.partnerOrgId ?? row.partnerOrgId,
        negotiatedCapCount: input.negotiatedCapCount ?? row.negotiatedCapCount,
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
  partnerOrgId: "org.partner-university",
  offeredCapabilities: [
    "dossier:read.anonymized",
    "rubric:benchmark.read",
    "cohort:aggregate.export",
  ] as ("dossier:read.anonymized" | "rubric:benchmark.read" | "cohort:aggregate.export")[],
  requestedCapabilities: [
    "dossier:read.anonymized",
    "cohort:aggregate.export",
    "marketplace:listing.publish",
  ] as ("dossier:read.anonymized" | "cohort:aggregate.export" | "marketplace:listing.publish")[],
  ttlHours: 24,
  simulateDegraded: false,
};

describe("R06-F37 Cross-Org Federated Sharing & Data Marketplace", () => {
  it("negotiates intersected capabilities with HMAC-SHA256 handshake and < 50ms SLA", () => {
    const res = negotiateFederationHandshake("tenant-a", VALID_PAYLOAD, false, TEST_FED_KEY);
    expect(res.negotiationSlaMet).toBe(true);
    expect(res.negotiatedCapabilities).toEqual([
      "cohort:aggregate.export",
      "dossier:read.anonymized",
    ]);
    expect(
      verifyFederationHandshake(
        "tenant-a",
        VALID_PAYLOAD.partnerOrgId,
        res.negotiatedCapabilities,
        res.ttlHours,
        res.handshakeSignatureHex,
        TEST_FED_KEY,
      ),
    ).toBe(true);
    expect(
      verifyFederationHandshake(
        "tenant-b",
        VALID_PAYLOAD.partnerOrgId,
        res.negotiatedCapabilities,
        res.ttlHours,
        res.handshakeSignatureHex,
        TEST_FED_KEY,
      ),
    ).toBe(false);

    const deg = negotiateFederationHandshake("tenant-a", VALID_PAYLOAD, true, TEST_FED_KEY);
    expect(deg.negotiatedCapabilities).toEqual(["dossier:read.anonymized"]);
    expect(deg.ttlHours).toBe(1);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF37List(new Request("https://app.test/api/v2/prod/federated-sharing"), {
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

    const forbidden = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member"), federationKey: TEST_FED_KEY },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ partnerOrgId: "x", offeredCapabilities: [], requestedCapabilities: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), federationKey: TEST_FED_KEY },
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
      federationKey: TEST_FED_KEY,
    };

    const created = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f37" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; event: { specversion: string } };
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f37" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f37" },
        body: JSON.stringify({ ...VALID_PAYLOAD, ttlHours: 48 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF37Patch(
      new Request(`https://app.test/api/v2/prod/federated-sharing/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVOKED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF37Stream(
      new Request(`https://app.test/api/v2/prod/federated-sharing/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF37Get(
      new Request(`https://app.test/api/v2/prod/federated-sharing/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF37Delete(
      new Request(`https://app.test/api/v2/prod/federated-sharing/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f37" },
        body: JSON.stringify({ ...VALID_PAYLOAD, ttlHours: 12 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded read-only fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
      federationKey: TEST_FED_KEY,
    };

    const first = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_READONLY");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF37Create(
      new Request("https://app.test/api/v2/prod/federated-sharing", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
