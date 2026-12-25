import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { EnterpriseScimSyncRow } from "@/lib/prod/batch06-repositories";
import {
  evaluateScimRebacSync,
  F27_CONTRACT,
  F27_EVENT_TYPE,
  F27_OWNER,
  handleF27Create,
  handleF27Delete,
  handleF27Get,
  handleF27List,
  handleF27Patch,
  handleF27Stream,
} from "@/lib/prod/f27-sso-scim";

const TEST_HMAC = new Uint8Array(32).fill(27);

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
  EnterpriseScimSyncRow,
  { readonly idpProtocol: string; readonly syncedTupleCount: number }
> {
  const store = new Map<string, EnterpriseScimSyncRow>();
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
        readonly idpProtocol: string;
        readonly syncedTupleCount: number;
      },
    ) {
      const row: EnterpriseScimSyncRow = {
        id: `f27-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        idpProtocol: input.idpProtocol,
        syncedTupleCount: input.syncedTupleCount,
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
        readonly idpProtocol?: string;
        readonly syncedTupleCount?: number;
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
      const next: EnterpriseScimSyncRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        idpProtocol: input.idpProtocol ?? row.idpProtocol,
        syncedTupleCount: input.syncedTupleCount ?? row.syncedTupleCount,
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
  idpProtocol: "SAML_2_0" as const,
  issuerUri: "https://idp.enterprise.example/saml/metadata",
  memberships: [
    {
      groupId: "grp-admins",
      externalId: "ext-alice",
      email: "alice@enterprise.example",
      role: "admin" as const,
    },
    {
      groupId: "grp-admins-dup",
      externalId: "ext-alice",
      email: "alice@enterprise.example",
      role: "admin" as const,
    },
    {
      groupId: "grp-members",
      externalId: "ext-bob",
      email: "bob@enterprise.example",
      role: "member" as const,
    },
  ],
  propagationLatencyMs: 22,
  simulateDegraded: false,
};

describe("R06-F27 SSO SAML/OIDC, SCIM & Immutable Audit Log (OWN-19)", () => {
  it("maps SCIM groups to deduplicated R22 ReBAC tuples and evaluates < 50ms SLA", () => {
    const res = evaluateScimRebacSync("tenant-a", VALID_PAYLOAD, false);
    expect(res.contract).toBe(F27_CONTRACT);
    expect(res.owner).toBe(F27_OWNER);
    expect(res.idpProtocol).toBe("SAML_2_0");
    expect(res.rebacTuples).toEqual([
      "tenant:tenant-a#admin@user:ext-alice",
      "tenant:tenant-a#member@user:ext-bob",
    ]);
    expect(res.syncedTupleCount).toBe(2);
    expect(res.duplicateMembershipsDropped).toBe(1);
    expect(res.propagationSlaMet).toBe(true);
    expect(res.auditChainDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF27List(new Request("https://app.test/api/v2/prod/sso-scim"), {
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

    const forbidden = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idpProtocol: "LDAP", issuerUri: "not-a-url", memberships: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f27" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      syncedTupleCount: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.syncedTupleCount).toBe(2);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F27_EVENT_TYPE);

    const replay = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f27" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f27" },
        body: JSON.stringify({ ...VALID_PAYLOAD, idpProtocol: "OIDC_1_0" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF27Patch(
      new Request(`https://app.test/api/v2/prod/sso-scim/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF27Patch(
      new Request(`https://app.test/api/v2/prod/sso-scim/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: createdJson.version,
          idpProtocol: "OIDC_1_0",
          status: "REVIEWED",
        }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);

    const stream = await handleF27Stream(
      new Request(`https://app.test/api/v2/prod/sso-scim/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF27Get(
      new Request(`https://app.test/api/v2/prod/sso-scim/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF27Delete(
      new Request(`https://app.test/api/v2/prod/sso-scim/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries.length).toBe(1);

    const resurrect = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f27" },
        body: JSON.stringify({ ...VALID_PAYLOAD, idpProtocol: "OIDC_1_0" }),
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
    };

    const startMs = performance.now();
    const first = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f27-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    const elapsedMs = performance.now() - startMs;
    expect(first.status).toBe(201);
    expect(elapsedMs).toBeLessThan(500);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_COMPLETED");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF27Create(
      new Request("https://app.test/api/v2/prod/sso-scim", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f27-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
