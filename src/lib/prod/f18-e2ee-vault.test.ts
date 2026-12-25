import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { SecurityAuditLedgerRow } from "@/lib/prod/batch04-repositories";

import {
  type E2eeVaultResult,
  evaluateRebacAccess,
  F18_CONTRACT_ID,
  F18_EVENT_TYPE,
  F18_FEATURE_CODE,
  handleF18Create,
  handleF18Delete,
  handleF18Get,
  handleF18List,
  handleF18Patch,
  handleF18Stream,
  sealVaultSecret,
  unsealVaultSecret,
} from "./f18-e2ee-vault";

const TEST_HMAC = new Uint8Array(32).fill(18);
const TEST_DEK = new Uint8Array(32).fill(42);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, SecurityAuditLedgerRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    SecurityAuditLedgerRow,
    { readonly vaultResourceId: string; readonly decisionEffect: string }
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
      return Array.from(rows.values()).filter(
        (r) => r.tenantId === tenantId && r.deletedAt === null,
      );
    },
    async create(
      input: CreateStateInput & { vaultResourceId: string; decisionEffect: string },
    ) {
      const now = new Date();
      const row: SecurityAuditLedgerRow = {
        id: `f18-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        vaultResourceId: input.vaultResourceId,
        decisionEffect: input.decisionEffect,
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
      input: UpdateStateInput & { vaultResourceId?: string; decisionEffect?: string },
    ) {
      const r = rows.get(input.id);
      if (
        !r ||
        r.tenantId !== input.tenantId ||
        r.deletedAt !== null ||
        r.version !== input.expectedVersion
      ) {
        return null;
      }
      const next: SecurityAuditLedgerRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        vaultResourceId: input.vaultResourceId ?? r.vaultResourceId,
        decisionEffect: input.decisionEffect ?? r.decisionEffect,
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
      usage.push({
        tenantId: u.tenantId,
        featureCode: u.featureCode,
        unitsConsumed: u.unitsConsumed,
      });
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
      dek: TEST_DEK,
    },
    rows,
    usageLedger,
    makeAuth,
  };
}

describe("R06-F18 Zero-Knowledge E2EE Sensitive Vault Mode (OWN-19)", () => {
  it("seals and unseals secrets with AES-256-GCM and rejects AAD or ciphertext tampering", () => {
    const secret = "candidate-ssn-999-00-1234";
    const env1 = sealVaultSecret(secret, "tenant-a", "vault-rec-1", TEST_DEK);
    const env2 = sealVaultSecret(secret, "tenant-a", "vault-rec-1", TEST_DEK);

    expect(env1.algorithm).toBe("aes-256-gcm");
    expect(env1.aad).toBe("tenant-a:vault-rec-1");
    expect(env1.ivB64).not.toBe(env2.ivB64);
    expect(env1.ciphertextB64).not.toContain(secret);
    expect(unsealVaultSecret(env1, "tenant-a", "vault-rec-1", TEST_DEK)).toBe(secret);

    // Cross-tenant AAD tamper rejection
    expect(() => unsealVaultSecret(env1, "tenant-b", "vault-rec-1", TEST_DEK)).toThrow();
    // Tampered authTag rejection
    expect(() =>
      unsealVaultSecret(
        { ...env1, authTagB64: Buffer.alloc(16, 0).toString("base64") },
        "tenant-a",
        "vault-rec-1",
        TEST_DEK,
      ),
    ).toThrow();
  });

  it("evaluates Zanzibar ReBAC relationship graphs with ALLOW/DENY under < 6ms SLA", () => {
    const allowRes = evaluateRebacAccess({
      vaultResourceId: "vault-001",
      subject: "user:alice",
      action: "unseal",
      tuples: [
        { object: "group:security-eng", relation: "member", subject: "user:alice" },
        { object: "vault:vault-001", relation: "parent", subject: "folder:hr-vault" },
        { object: "folder:hr-vault", relation: "editor", subject: "group:security-eng" },
      ],
      degraded: false,
    });
    expect(allowRes.contractVersion).toBe(F18_CONTRACT_ID);
    expect(allowRes.decisionEffect).toBe("ALLOW");
    expect(allowRes.p99SlaCompliant).toBe(true);
    expect(allowRes.decisionLatencyMs).toBeLessThan(6);

    const denyRes = evaluateRebacAccess({
      vaultResourceId: "vault-001",
      subject: "user:bob",
      action: "rotate",
      tuples: [{ object: "vault:vault-001", relation: "viewer", subject: "user:bob" }],
      degraded: false,
    });
    expect(denyRes.decisionEffect).toBe("DENY");
  });

  it("enforces fail-closed auth (401/403), rejects spoofed headers, and validates Zod payloads (400)", async () => {
    const { deps, makeAuth } = createHarness();

    const spoofed = await handleF18List(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        headers: { "x-tenant-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(spoofed.status).toBe(401);

    const viewerWrite = await handleF18Create(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({
          vaultResourceId: "v1",
          secretPlaintext: "top-secret",
          subject: "user:u1",
          tuples: [],
        }),
      }),
      deps,
    );
    expect(viewerWrite.status).toBe(403);

    const badZod = await handleF18Create(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({ vaultResourceId: "", secretPlaintext: "" }),
      }),
      deps,
    );
    expect(badZod.status).toBe(400);
  });

  it("handles full CRUD, zero plaintext persistence, idempotency, optimistic lock, IDOR, soft-delete resurrection block, immutable ledger, CloudEvents, and SSE", async () => {
    const { deps, rows, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);
    const secretText = "ultra-sensitive-comp-offer-420k";

    const payload = {
      vaultResourceId: "vault-offer-1",
      classification: "FINANCIAL" as const,
      secretPlaintext: secretText,
      subject: "user:actor-a",
      action: "write" as const,
      tuples: [{ object: "vault:vault-offer-1", relation: "owner" as const, subject: "user:actor-a" }],
    };

    const c1 = await handleF18Create(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f18-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      decisionEffect: string;
      result: E2eeVaultResult;
      event: { specversion: string; type: string };
    };
    expect(created.decisionEffect).toBe("ALLOW");
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F18_EVENT_TYPE);
    expect(created.result.sealedEnvelope).not.toBeNull();
    expect(
      unsealVaultSecret(created.result.sealedEnvelope!, "tenant-a", "vault-offer-1", TEST_DEK),
    ).toBe(secretText);

    // Zero plaintext persisted in stored row
    const storedRow = rows.get(created.id)!;
    expect(JSON.stringify(storedRow.payloadJson)).not.toContain(secretText);
    expect(JSON.stringify(storedRow.resultJson)).not.toContain(secretText);

    // Idempotent replay -> 200
    const replay = await handleF18Create(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f18-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    // Idempotency key conflict -> 409
    const conflict = await handleF18Create(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f18-1", ...authA },
        body: JSON.stringify({ ...payload, vaultResourceId: "vault-offer-2" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    // Cross-tenant IDOR -> 404
    const idor = await handleF18Get(
      new Request(`https://app.test/api/v2/prod/e2ee-vault/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    // Optimistic lock PATCH -> 200, stale version -> 409
    const pOk = await handleF18Patch(
      new Request(`https://app.test/api/v2/prod/e2ee-vault/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({
          expectedVersion: 1,
          action: "rotate",
          rotateSecretPlaintext: "rotated-secret-999",
        }),
      }),
      created.id,
      deps,
    );
    expect(pOk.status).toBe(200);

    const pStale = await handleF18Patch(
      new Request(`https://app.test/api/v2/prod/e2ee-vault/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, action: "read" }),
      }),
      created.id,
      deps,
    );
    expect(pStale.status).toBe(409);

    // SSE stream -> 200 with CloudEvents 1.0 type
    const sse = await handleF18Stream(
      new Request(`https://app.test/api/v2/prod/e2ee-vault/${created.id}/stream`, {
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(sse.status).toBe(200);
    expect(await sse.text()).toContain(F18_EVENT_TYPE);

    // Soft delete -> 200, usage ledger immutable (not refunded), resurrection blocked -> 404
    const del = await handleF18Delete(
      new Request(`https://app.test/api/v2/prod/e2ee-vault/${created.id}`, {
        method: "DELETE",
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F18_FEATURE_CODE)).toBe(1);

    const resurrect = await handleF18Create(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f18-1", ...authA },
        body: JSON.stringify({ ...payload, vaultResourceId: "different-after-delete" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limits and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);

    const ok = await handleF18Create(
      new Request("https://app.test/api/v2/prod/e2ee-vault", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          vaultResourceId: "vault-degraded-1",
          secretPlaintext: "degraded-secret",
          subject: "user:actor-rl",
          action: "write",
          tuples: [{ object: "vault:vault-degraded-1", relation: "owner", subject: "user:actor-rl" }],
          simulateDegraded: true,
        }),
      }),
      deps,
    );
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { degradedFallbackUsed: boolean; latencyMs: number };
    expect(body.degradedFallbackUsed).toBe(true);
    expect(body.latencyMs).toBeLessThan(500);

    const limited = await handleF18List(
      new Request("https://app.test/api/v2/prod/e2ee-vault", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
