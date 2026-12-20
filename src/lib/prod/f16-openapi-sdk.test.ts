import { describe, expect, it } from "vitest";

import { sha256Hex, TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ApiKeyGrantRow } from "@/lib/prod/batch04-repositories";
import {
  evaluateOpenApiSdkGrant,
  handleF16Create,
  handleF16Delete,
  handleF16Get,
  handleF16List,
  handleF16Patch,
  handleF16Stream,
} from "@/lib/prod/f16-openapi-sdk";

const TEST_HMAC = new Uint8Array(32).fill(16);

function makeAuthDeps(role: "owner" | "admin" | "member" | "viewer" = "owner", tenantId = "tenant-a") {
  return {
    getSessionFn: async () => ({ userId: "user-1", role: "user", email: "user@example.com", persistent: false, issuedAt: new Date("2026-12-18T00:00:00Z"), expiresAt: new Date("2026-12-25T00:00:00Z") }),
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
  ApiKeyGrantRow,
  { readonly grantScope: string; readonly contractVersion: string }
> {
  const store = new Map<string, ApiKeyGrantRow>();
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
    async create(input: CreateStateInput & { readonly grantScope: string; readonly contractVersion: string }) {
      const row: ApiKeyGrantRow = {
        id: `f16-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        grantScope: input.grantScope,
        contractVersion: input.contractVersion,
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
      input: UpdateStateInput & { readonly grantScope?: string; readonly contractVersion?: string },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: ApiKeyGrantRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        grantScope: input.grantScope ?? row.grantScope,
        contractVersion: input.contractVersion ?? row.contractVersion,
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
  grantScope: "dossiers:read",
  contractVersion: "1.0.0",
  targetLanguage: "typescript" as const,
  operations: [
    {
      operationId: "listDossiers",
      method: "GET" as const,
      path: "/api/v2/prod/openapi-sdk",
      requestFields: [],
      responseFields: ["id", "status"],
    },
  ],
  frozen: true,
};

describe("R06-F16 Frozen v1.0 OpenAPI/gRPC & Typed Client SDKs", () => {
  it("computes deterministic contract digest and stays under < 15ms SLA", () => {
    const a = evaluateOpenApiSdkGrant({ ...VALID_PAYLOAD, simulateDegraded: false }, false);
    const b = evaluateOpenApiSdkGrant({ ...VALID_PAYLOAD, simulateDegraded: false }, false);
    expect(a.openApiDigest).toBe(b.openApiDigest);
    expect(a.openApiDigest).toBe(sha256Hex(JSON.stringify({
      contractVersion: "1.0.0",
      frozen: true,
      operations: VALID_PAYLOAD.operations,
    })));
    expect(a.slaCompliant).toBe(true);
    expect(a.generatedClientStub).toContain("listDossiers");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF16List(
      new Request("https://app.test/api/v2/prod/openapi-sdk"),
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

    const forbidden = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantScope: "" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency replay 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f16" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; version: number; event: { specversion: string } };
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f16" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f16" },
        body: JSON.stringify({ ...VALID_PAYLOAD, grantScope: "other:write" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF16Patch(
      new Request(`https://app.test/api/v2/prod/openapi-sdk/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVOKED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF16Stream(
      new Request(`https://app.test/api/v2/prod/openapi-sdk/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF16Get(
      new Request(`https://app.test/api/v2/prod/openapi-sdk/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF16Delete(
      new Request(`https://app.test/api/v2/prod/openapi-sdk/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries.length).toBe(1);

    const resurrect = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f16" },
        body: JSON.stringify({ ...VALID_PAYLOAD, grantScope: "mutated:scope" }),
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

    const first = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_ACTIVE");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF16Create(
      new Request("https://app.test/api/v2/prod/openapi-sdk", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
