import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ReferenceBriefPackRow } from "@/lib/prod/batch14-repositories";
import {
  buildReferenceBriefPack,
  F68_EVENT_TYPE,
  handleF68Create,
  handleF68Delete,
  handleF68Get,
  handleF68List,
  handleF68Patch,
  handleF68Stream,
} from "@/lib/prod/f68-reference-brief-pack";

const TEST_HMAC = new Uint8Array(32).fill(68);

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
  ReferenceBriefPackRow,
  { readonly referenceCount: number; readonly talkingPointsCount: number }
> {
  const store = new Map<string, ReferenceBriefPackRow>();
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
        readonly referenceCount: number;
        readonly talkingPointsCount: number;
      },
    ) {
      const row: ReferenceBriefPackRow = {
        id: `f68-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        referenceCount: input.referenceCount,
        talkingPointsCount: input.talkingPointsCount,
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
        readonly referenceCount?: number;
        readonly talkingPointsCount?: number;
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
      const next: ReferenceBriefPackRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        referenceCount: input.referenceCount ?? row.referenceCount,
        talkingPointsCount: input.talkingPointsCount ?? row.talkingPointsCount,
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
  targetRole: "Staff Backend Engineer",
  companyName: "Acme Cloud",
  loopThemes: ["System Reliability", "Cross-Team Leadership"],
  references: [
    {
      name: "Priya Nair",
      relationship: "Former Engineering Manager",
      sharedWins: [
        "Led incident reliability overhaul cutting P0 alerts by 60%",
        "Coordinated cross-team migration across four services",
      ],
    },
    {
      name: "Marcus Lee",
      relationship: "Principal Peer",
      sharedWins: ["Mentored three engineers during leadership transition"],
    },
  ],
  simulateDegraded: false,
};

describe("R06-F68 Reference-Prep & Backchannel Brief Pack", () => {
  it("builds 1-page talking-points sheets aligned with loop themes and a SHA-256 PDF manifest", () => {
    const res = buildReferenceBriefPack(VALID_PAYLOAD, false);
    expect(res.referenceCount).toBe(2);
    expect(res.talkingPointsCount).toBe(3);
    expect(res.pdfReady).toBe(true);
    expect(res.pdfManifest.pdfReady).toBe(true);
    expect(res.pdfManifest.pageCount).toBe(2);
    expect(res.pdfManifest.format).toBe("PDF");
    expect(res.pdfManifest.digestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.sheets[0]?.pageNumber).toBe(1);
    expect(res.sheets[0]?.alignedThemes).toContain("System Reliability");
    expect(res.sheets[0]?.alignedThemes).toContain("Cross-Team Leadership");
    expect(res.sheets[1]?.pageNumber).toBe(2);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF68List(
      new Request("https://app.test/api/v2/prod/reference-brief-pack"),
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

    const forbidden = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetRole: "X", companyName: "Y", loopThemes: [], references: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f68" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      referenceCount: number;
      talkingPointsCount: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("READY");
    expect(createdJson.referenceCount).toBe(2);
    expect(createdJson.talkingPointsCount).toBe(3);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F68_EVENT_TYPE);
    expect(createdJson.auditChecksum).toMatch(/^[a-f0-9]{64}$/);

    const replay = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f68" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f68" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyName: "Other Corp" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF68Patch(
      new Request(`https://app.test/api/v2/prod/reference-brief-pack/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "DRAFT" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF68Patch(
      new Request(`https://app.test/api/v2/prod/reference-brief-pack/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "READY" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF68Stream(
      new Request(`https://app.test/api/v2/prod/reference-brief-pack/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF68Get(
      new Request(`https://app.test/api/v2/prod/reference-brief-pack/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF68Delete(
      new Request(`https://app.test/api/v2/prod/reference-brief-pack/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f68" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyName: "Resurrect Corp" }),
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

    const first = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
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

    const limited = await handleF68Create(
      new Request("https://app.test/api/v2/prod/reference-brief-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
