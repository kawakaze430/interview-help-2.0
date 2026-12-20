import { describe, expect, it } from "vitest";

import {
  computeChainedAuditChecksum,
  computePayloadHash,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CollabCrdtSnapshotRow } from "@/lib/prod/batch05-repositories";
import {
  evaluateCrdtDeltaMerge,
  F22_CONTRACT_ID,
  F22_EVENT_TYPE,
  handleF22Create,
  handleF22Delete,
  handleF22Get,
  handleF22List,
  handleF22Patch,
  handleF22Stream,
} from "@/lib/prod/f22-crdt-collab";

const TEST_HMAC = new Uint8Array(32).fill(22);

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
  CollabCrdtSnapshotRow,
  { readonly documentId: string; readonly lamportClock: number }
> {
  const store = new Map<string, CollabCrdtSnapshotRow>();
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
      input: CreateStateInput & { readonly documentId: string; readonly lamportClock: number },
    ) {
      const row: CollabCrdtSnapshotRow = {
        id: `f22-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        documentId: input.documentId,
        lamportClock: input.lamportClock,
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
      input: UpdateStateInput & { readonly documentId?: string; readonly lamportClock?: number },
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
      const next: CollabCrdtSnapshotRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        documentId: input.documentId ?? row.documentId,
        lamportClock: input.lamportClock ?? row.lamportClock,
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
  documentId: "doc-rubric-001",
  baseLamportClock: 5,
  baseStateVector: { "editor-a": 3, "editor-b": 5 },
  baseFields: { title: "Initial", notes: "Draft" },
  deltas: [
    {
      editorId: "editor-b",
      lamportClock: 7,
      opKey: "title",
      opType: "SET" as const,
      value: "Revised by B",
    },
    {
      editorId: "editor-a",
      lamportClock: 7,
      opKey: "title",
      opType: "SET" as const,
      value: "Revised by A",
    },
    {
      editorId: "editor-c",
      lamportClock: 8,
      opKey: "notes",
      opType: "DELETE" as const,
      value: "",
    },
  ],
  presence: [
    {
      editorId: "editor-b",
      displayName: "Bob",
      cursorOffset: 42,
      selectionLength: 4,
      lamportClock: 7,
      color: "#2563eb",
    },
    {
      editorId: "editor-a",
      displayName: "Alice",
      cursorOffset: 10,
      selectionLength: 0,
      lamportClock: 7,
      color: "#16a34a",
    },
  ],
  simulateDegraded: false,
};

describe("R06-F22 R11 CRDT Multiplayer Co-Editing & Presence", () => {
  it("merges concurrent deltas deterministically with Lamport monotonicity and < 40ms SLA across 25 editors", () => {
    const a = evaluateCrdtDeltaMerge(VALID_PAYLOAD, false);
    const reversed = {
      ...VALID_PAYLOAD,
      deltas: [...VALID_PAYLOAD.deltas].reverse(),
      presence: [...VALID_PAYLOAD.presence].reverse(),
    };
    const b = evaluateCrdtDeltaMerge(reversed, false);

    expect(a.contractId).toBe(F22_CONTRACT_ID);
    expect(a.stateDigest).toBe(b.stateDigest);
    expect(a.mergedLamportClock).toBe(9);
    // Tie at lamportClock 7 broken deterministically by editorId ASC -> editor-b overwrites editor-a
    expect(a.mergedFields.title).toBe("Revised by B");
    expect(a.mergedFields.notes).toBeUndefined();
    expect(a.tombstones).toEqual(["notes"]);
    expect(a.conflictCount).toBe(1);
    expect(a.activePresence.map((p) => p.editorId)).toEqual(["editor-a", "editor-b"]);
    expect(a.slaCompliant).toBe(true);

    const twentyFiveDeltas = Array.from({ length: 25 }, (_, i) => ({
      editorId: `editor-${String(i).padStart(2, "0")}`,
      lamportClock: 10 + i,
      opKey: `section-${i}`,
      opType: "SET" as const,
      value: `content-${i}`,
    }));
    const large = evaluateCrdtDeltaMerge(
      { ...VALID_PAYLOAD, deltas: twentyFiveDeltas, presence: [] },
      false,
    );
    expect(large.editorCount).toBe(25);
    expect(large.mergedLamportClock).toBe(35);
    expect(large.propagationMs).toBeLessThan(40);
    expect(large.slaCompliant).toBe(true);
  });

  it("enforces fail-closed auth 401/403, rejects spoofed identity headers, and validates Zod 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF22List(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        headers: {
          "x-user-id": "spoofed-admin",
          "x-tenant-id": "spoofed-tenant",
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

    const forbidden = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ documentId: "", deltas: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, chained checksum, optimistic lock 200/409, soft delete 404 resurrection block, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f22" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      lamportClock: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F22_EVENT_TYPE);
    expect(createdJson.lamportClock).toBe(9);
    const expectedChecksum = computeChainedAuditChecksum(
      "0".repeat(64),
      "tenant-a",
      "ACTIVE",
      computePayloadHash(VALID_PAYLOAD),
      TEST_HMAC,
    );
    expect(createdJson.auditChecksum).toBe(expectedChecksum);

    const replay = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f22" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f22" },
        body: JSON.stringify({ ...VALID_PAYLOAD, documentId: "doc-other" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF22Patch(
      new Request(`https://app.test/api/v2/prod/crdt-collab/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "SYNCED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF22Patch(
      new Request(`https://app.test/api/v2/prod/crdt-collab/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "SYNCED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; lamportClock: number };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.lamportClock).toBe(10);

    const stream = await handleF22Stream(
      new Request(`https://app.test/api/v2/prod/crdt-collab/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF22Get(
      new Request(`https://app.test/api/v2/prod/crdt-collab/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF22Delete(
      new Request(`https://app.test/api/v2/prod/crdt-collab/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries.length).toBe(1);

    const resurrect = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f22" },
        body: JSON.stringify({ ...VALID_PAYLOAD, documentId: "doc-mutated" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limit (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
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

    const limited = await handleF22Create(
      new Request("https://app.test/api/v2/prod/crdt-collab", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
