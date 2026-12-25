import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { E2eeInterviewVaultRow } from "@/lib/prod/batch15-repositories";
import {
  handleF74Create,
  handleF74Delete,
  handleF74Get,
  handleF74List,
  handleF74Patch,
  handleF74Stream,
  sealE2eeVaultEnvelope,
} from "@/lib/prod/f74-e2ee-interview-vault";

const TEST_HMAC = new Uint8Array(32).fill(74);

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
  E2eeInterviewVaultRow,
  { readonly plaintextStoredBytes: number; readonly cryptoShredded: boolean }
> {
  const store = new Map<string, E2eeInterviewVaultRow>();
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
      input: CreateStateInput & { readonly plaintextStoredBytes: number; readonly cryptoShredded: boolean },
    ) {
      const row: E2eeInterviewVaultRow = {
        id: `f74-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        plaintextStoredBytes: input.plaintextStoredBytes,
        cryptoShredded: input.cryptoShredded,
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
      input: UpdateStateInput & { readonly plaintextStoredBytes?: number; readonly cryptoShredded?: boolean },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: E2eeInterviewVaultRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        plaintextStoredBytes: input.plaintextStoredBytes ?? row.plaintextStoredBytes,
        cryptoShredded: input.cryptoShredded ?? row.cryptoShredded,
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
      store.set(id, { ...row, deletedAt: new Date(), status: "SHREDDED", cryptoShredded: true });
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
  vaultLabel: "Senior Staff Loop Notes",
  cipherAlgorithm: "AES-256-GCM" as const,
  keyId: "client-zk-key-001",
  ivBase64: "MTIzNDU2Nzg5MDEy",
  authTagBase64: "YWJjZGVmZ2hpamtsbW5vcA==",
  ciphertextBase64: "U2VhbGVkQ2lwaGVydGV4dEJ5dGVzT25seQ==",
  autoPurgePostHireDays: 14,
  simulateDegraded: false,
};

describe("R06-F74 E2EE Interview Vault & Zero-Retention Purge", () => {
  it("seals AES-256-GCM envelopes with zero plaintext stored on server", () => {
    const res = sealE2eeVaultEnvelope(VALID_PAYLOAD, false);
    expect(res.plaintextStoredBytes).toBe(0);
    expect(res.cryptoShredded).toBe(false);
    expect(res.ciphertextSha256).toHaveLength(64);
  });

  it("enforces fail-closed auth 401/403 and rejects plaintext fields (strict Zod 400)", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF74List(new Request("https://app.test/api/v2/prod/e2ee-interview-vault"), {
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

    const forbidden = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const plaintextRejected = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, plaintextTranscript: "forbidden raw text" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(plaintextRejected.status).toBe(400);
  });

  it("supports idempotency 201/200/409, verified crypto shred PATCH, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f74" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      plaintextStoredBytes: number;
      event: { specversion: string };
    };
    expect(createdJson.plaintextStoredBytes).toBe(0);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f74" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f74" },
        body: JSON.stringify({ ...VALID_PAYLOAD, vaultLabel: "Different Vault" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const shredded = await handleF74Patch(
      new Request(`https://app.test/api/v2/prod/e2ee-interview-vault/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, triggerCryptoShred: true }),
      }),
      createdJson.id,
      deps,
    );
    expect(shredded.status).toBe(200);
    const shreddedJson = (await shredded.json()) as {
      status: string;
      cryptoShredded: boolean;
      result: { shredCertificateSha256: string | null };
    };
    expect(shreddedJson.status).toBe("SHREDDED");
    expect(shreddedJson.cryptoShredded).toBe(true);
    expect(shreddedJson.result.shredCertificateSha256).toHaveLength(64);

    const badVer = await handleF74Patch(
      new Request(`https://app.test/api/v2/prod/e2ee-interview-vault/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "SEALED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF74Stream(
      new Request(`https://app.test/api/v2/prod/e2ee-interview-vault/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF74Get(
      new Request(`https://app.test/api/v2/prod/e2ee-interview-vault/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF74Delete(
      new Request(`https://app.test/api/v2/prod/e2ee-interview-vault/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f74" },
        body: JSON.stringify({ ...VALID_PAYLOAD, vaultLabel: "Resurrect Attempt" }),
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

    const first = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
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

    const limited = await handleF74Create(
      new Request("https://app.test/api/v2/prod/e2ee-interview-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
