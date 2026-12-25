import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CareerPivotReframeRow } from "@/lib/prod/batch15-repositories";
import {
  F71_EVENT_TYPE,
  generateCareerPivotReframe,
  handleF71Create,
  handleF71Delete,
  handleF71Get,
  handleF71List,
  handleF71Patch,
  handleF71Stream,
} from "@/lib/prod/f71-career-pivot-reframer";

const TEST_HMAC = new Uint8Array(32).fill(71);

function makeAuthDeps(role: "owner" | "admin" | "member" | "viewer" = "owner", tenantId = "tenant-a") {
  return {
    getSessionFn: async () => ({
      userId: "user-1",
      role: "user",
      email: "user@example.com",
      persistent: false,
      issuedAt: new Date("2026-12-19T00:00:00Z"),
      expiresAt: new Date("2026-12-26T00:00:00Z"),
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
  CareerPivotReframeRow,
  { readonly pivotQaCount: number; readonly pitchWordCount: number }
> {
  const store = new Map<string, CareerPivotReframeRow>();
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
      input: CreateStateInput & { readonly pivotQaCount: number; readonly pitchWordCount: number },
    ) {
      const row: CareerPivotReframeRow = {
        id: `f71-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        pivotQaCount: input.pivotQaCount,
        pitchWordCount: input.pitchWordCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: new Date("2026-12-19T00:00:00Z"),
        updatedAt: new Date("2026-12-19T00:00:00Z"),
      };
      store.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { readonly pivotQaCount?: number; readonly pitchWordCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: CareerPivotReframeRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        pivotQaCount: input.pivotQaCount ?? row.pivotQaCount,
        pitchWordCount: input.pitchWordCount ?? row.pitchWordCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: row.version + 1,
        updatedAt: new Date("2026-12-19T00:01:00Z"),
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
  priorDomain: "Military Logistics",
  targetRole: "Operations Program Manager",
  transferableSkills: ["Risk Mitigation", "Cross-Functional Coordination", "Supply Chain Telemetry"],
  accomplishments: [
    "Reduced regional deployment lead times by 28% across 14 distribution hubs",
    "Led a 40-person readiness unit through zero-defect annual compliance audits",
  ],
  simulateDegraded: false,
};

describe("R06-F71 Career-Pivot Narrative Reframer", () => {
  it("generates a deterministic 60s pitch and 5 tailored pivot Q&As with SHA-256 digest", () => {
    const first = generateCareerPivotReframe(VALID_PAYLOAD, false);
    const second = generateCareerPivotReframe(VALID_PAYLOAD, false);

    expect(first.pivotQaCount).toBe(5);
    expect(first.pivotQas).toHaveLength(5);
    expect(first.pitchWordCount).toBeGreaterThan(50);
    expect(first.pitch60s).toContain("Military Logistics");
    expect(first.pitch60s).toContain("Operations Program Manager");
    expect(first.narrativeDigestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.narrativeDigestSha256).toBe(second.narrativeDigestSha256);
    expect(first.degradedFallbackUsed).toBe(false);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF71List(new Request("https://app.test/api/v2/prod/career-pivot-reframer"), {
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

    const forbidden = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          priorDomain: "A",
          targetRole: "PM",
          transferableSkills: [],
          accomplishments: [],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f71" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      pivotQaCount: number;
      pitchWordCount: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("READY");
    expect(createdJson.pivotQaCount).toBe(5);
    expect(createdJson.pitchWordCount).toBeGreaterThan(50);
    expect(createdJson.auditChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F71_EVENT_TYPE);

    const replay = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f71" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f71" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetRole: "Technical Product Manager" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF71Patch(
      new Request(`https://app.test/api/v2/prod/career-pivot-reframer/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "PRACTICED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF71Patch(
      new Request(`https://app.test/api/v2/prod/career-pivot-reframer/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "PRACTICED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("PRACTICED");
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF71Stream(
      new Request(`https://app.test/api/v2/prod/career-pivot-reframer/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF71Get(
      new Request(`https://app.test/api/v2/prod/career-pivot-reframer/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF71Delete(
      new Request(`https://app.test/api/v2/prod/career-pivot-reframer/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    // Soft delete must block resurrection with 404 BEFORE payloadHash 409 check
    const resurrect = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f71" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetRole: "Different Role" }),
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

    const first = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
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

    const limited = await handleF71Create(
      new Request("https://app.test/api/v2/prod/career-pivot-reframer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
