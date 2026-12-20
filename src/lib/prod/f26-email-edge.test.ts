import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CommsDeliveryLogRow } from "@/lib/prod/batch06-repositories";
import {
  handleF26Create,
  handleF26Delete,
  handleF26Get,
  handleF26List,
  handleF26Patch,
  handleF26Stream,
  planEmailEdgeDispatch,
  verifyEmailEdgeEnvelope,
} from "@/lib/prod/f26-email-edge";

const TEST_HMAC = new Uint8Array(32).fill(26);
const TEST_DKIM = new Uint8Array(32).fill(62);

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
  CommsDeliveryLogRow,
  { readonly senderDomain: string; readonly recipientCount: number }
> {
  const store = new Map<string, CommsDeliveryLogRow>();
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
      input: CreateStateInput & { readonly senderDomain: string; readonly recipientCount: number },
    ) {
      const row: CommsDeliveryLogRow = {
        id: `f26-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        senderDomain: input.senderDomain,
        recipientCount: input.recipientCount,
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
      input: UpdateStateInput & { readonly senderDomain?: string; readonly recipientCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: CommsDeliveryLogRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        senderDomain: input.senderDomain ?? row.senderDomain,
        recipientCount: input.recipientCount ?? row.recipientCount,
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
  senderDomain: "mail.vitatalent.io",
  dkimSelector: "dossier2026",
  mtaStsMode: "enforce" as const,
  recipients: ["recruiter@acme.com", "hiring@acme.com"],
  subject: "Follow-up: Staff Engineer Interview",
  replyThreadId: "thr_9001",
  simulateDegraded: false,
};

describe("R06-F26 Branded Email Edge & Inbound Reply Pipe", () => {
  it("signs DKIM/MTA-STS envelope with HMAC-SHA256 and verifies in constant time", () => {
    const plan = planEmailEdgeDispatch("tenant-a", VALID_PAYLOAD, false, TEST_DKIM);
    expect(plan.enqueueSlaMet).toBe(true);
    expect(plan.recipientCount).toBe(2);
    expect(
      verifyEmailEdgeEnvelope(
        "tenant-a",
        VALID_PAYLOAD.senderDomain,
        VALID_PAYLOAD.replyThreadId,
        plan.bodyDigestSha256,
        plan.dkimSignature,
        TEST_DKIM,
      ),
    ).toBe(true);
    expect(
      verifyEmailEdgeEnvelope(
        "tenant-b",
        VALID_PAYLOAD.senderDomain,
        VALID_PAYLOAD.replyThreadId,
        plan.bodyDigestSha256,
        plan.dkimSignature,
        TEST_DKIM,
      ),
    ).toBe(false);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF26List(new Request("https://app.test/api/v2/prod/email-edge"), {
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

    const forbidden = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer"), dkimKey: TEST_DKIM },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ senderDomain: "not a domain", recipients: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), dkimKey: TEST_DKIM },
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
      dkimKey: TEST_DKIM,
    };

    const created = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f26" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; event: { specversion: string } };
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f26" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f26" },
        body: JSON.stringify({ ...VALID_PAYLOAD, subject: "Different subject" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF26Patch(
      new Request(`https://app.test/api/v2/prod/email-edge/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "DELIVERED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF26Stream(
      new Request(`https://app.test/api/v2/prod/email-edge/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF26Get(
      new Request(`https://app.test/api/v2/prod/email-edge/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF26Delete(
      new Request(`https://app.test/api/v2/prod/email-edge/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f26" },
        body: JSON.stringify({ ...VALID_PAYLOAD, subject: "Mutated" }),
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
      dkimKey: TEST_DKIM,
    };

    const first = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_ENQUEUED");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF26Create(
      new Request("https://app.test/api/v2/prod/email-edge", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
