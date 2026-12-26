import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { RejectionAutopsyRow } from "@/lib/prod/batch14-repositories";
import {
  F69_EVENT_TYPE,
  handleF69Create,
  handleF69Delete,
  handleF69Get,
  handleF69List,
  handleF69Patch,
  handleF69Stream,
  synthesizeRejectionAutopsy,
} from "@/lib/prod/f69-rejection-autopsy";

const TEST_HMAC = crypto.getRandomValues(new Uint8Array(32));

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
  RejectionAutopsyRow,
  { readonly linkedGapsCount: number; readonly recoveryDrillsCount: number }
> {
  const store = new Map<string, RejectionAutopsyRow>();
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
        readonly linkedGapsCount: number;
        readonly recoveryDrillsCount: number;
      },
    ) {
      const row: RejectionAutopsyRow = {
        id: `f69-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        linkedGapsCount: input.linkedGapsCount,
        recoveryDrillsCount: input.recoveryDrillsCount,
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
        readonly linkedGapsCount?: number;
        readonly recoveryDrillsCount?: number;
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
      const next: RejectionAutopsyRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        linkedGapsCount: input.linkedGapsCount ?? row.linkedGapsCount,
        recoveryDrillsCount: input.recoveryDrillsCount ?? row.recoveryDrillsCount,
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
  companyName: "Acme Cloud Systems",
  stageReached: "SYSTEM_DESIGN" as const,
  rejectionFeedback:
    "Strong baseline, but system scalability and sharding trade-offs needed deeper latency metrics and better handling of concurrency edge cases.",
  debriefNotes: [
    "Interviewer probed idempotency and retry backoff during partial writes.",
    "Felt verbose before framing the core architecture; need clearer structure.",
  ],
  simulateDegraded: false,
};

describe("R06-F69 Failed-Interview Root-Cause Autopsy", () => {
  it("synthesizes >=3 concrete root-cause gaps linked to SM-2 recovery drills", () => {
    const res = synthesizeRejectionAutopsy(VALID_PAYLOAD, false);
    expect(res.linkedGapsCount).toBeGreaterThanOrEqual(3);
    expect(res.recoveryDrillsCount).toBe(res.linkedGapsCount);
    expect(res.gaps.some((g) => g.category === "SYSTEM_DESIGN_SCALING")).toBe(true);
    expect(res.gaps.some((g) => g.category === "CONCURRENCY_EDGE_CASES")).toBe(true);
    expect(res.recoveryDrills.every((d) => d.drillId.startsWith("sm2-"))).toBe(true);
    expect(res.recoveryDrills.every((d) => d.initialIntervalDays >= 1)).toBe(true);

    const minimal = synthesizeRejectionAutopsy(
      {
        companyName: "Minimal Inc",
        stageReached: "HIRING_MANAGER",
        rejectionFeedback: "We decided to move forward with another candidate at this stage.",
        debriefNotes: ["Friendly chat overall."],
        simulateDegraded: false,
      },
      false,
    );
    expect(minimal.linkedGapsCount).toBe(3);
    expect(minimal.recoveryDrillsCount).toBe(3);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF69List(
      new Request("https://app.test/api/v2/prod/rejection-autopsy"),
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

    const forbidden = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ companyName: "A", stageReached: "INVALID", debriefNotes: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f69" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      linkedGapsCount: number;
      recoveryDrillsCount: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("REVIEW_PENDING");
    expect(createdJson.linkedGapsCount).toBeGreaterThanOrEqual(3);
    expect(createdJson.recoveryDrillsCount).toBe(createdJson.linkedGapsCount);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F69_EVENT_TYPE);

    const replay = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f69" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f69" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyName: "Different Corp" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patched = await handleF69Patch(
      new Request(`https://app.test/api/v2/prod/rejection-autopsy/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("REVIEWED");

    const badVer = await handleF69Patch(
      new Request(`https://app.test/api/v2/prod/rejection-autopsy/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "SYNTHESIZED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF69Stream(
      new Request(`https://app.test/api/v2/prod/rejection-autopsy/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF69Get(
      new Request(`https://app.test/api/v2/prod/rejection-autopsy/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF69Delete(
      new Request(`https://app.test/api/v2/prod/rejection-autopsy/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f69" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyName: "Resurrect Attempt Inc" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      linkedGapsCount: number;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.linkedGapsCount).toBeGreaterThanOrEqual(3);

    const limited = await handleF69Create(
      new Request("https://app.test/api/v2/prod/rejection-autopsy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("distinguishes baseline suggestions and selects only reviewed drill IDs", () => {
  const r = synthesizeRejectionAutopsy({ ...VALID_PAYLOAD, approved: [] }, false);
  expect(r.approvedDrills).toEqual([]);
  expect(r.gaps[0].excerpt).toBeTruthy();
  const reviewed = synthesizeRejectionAutopsy({ ...VALID_PAYLOAD, approved: [r.recoveryDrills[0].drillId, "unknown"] }, false);
  expect(reviewed.approvedDrills).toEqual([r.recoveryDrills[0]]);
  expect(synthesizeRejectionAutopsy(VALID_PAYLOAD, true).gaps.every(g => g.excerpt === null)).toBe(true);
});

it("retains the reviewed link to a specific drill", () => {
  const first = synthesizeRejectionAutopsy(VALID_PAYLOAD, false);
  const checked = synthesizeRejectionAutopsy({ ...VALID_PAYLOAD, approved: [first.recoveryDrills[1].drillId] }, false);
  expect(checked.approvedDrills[0].gapCategory).toBe(checked.gaps[1].category);
  expect(checked.recoveryDrills[1].drillPrompt).toBe(first.recoveryDrills[1].drillPrompt);
});

it("does not misread rapid, start or infrastructure as API, STAR or structure feedback", () => {
  const review = synthesizeRejectionAutopsy({ ...VALID_PAYLOAD,
    rejectionFeedback: "The infrastructure division needed a rapid start.",
    debriefNotes: ["Friendly discussion.", "Missed two edge-cases.", "Review APIs and indices."],
  }, false);
  expect(review.gaps.filter(g => g.evidenceSource === "REJECTION_FEEDBACK")).toEqual([]);
  expect(review.gaps.find(g => g.category === "API_DATA_MODELING")?.excerpt).toBe("Review APIs and indices.");
  expect(review.gaps.find(g => g.category === "CONCURRENCY_EDGE_CASES")?.excerpt).toBe("Missed two edge-cases.");
  expect(review.gaps.find(g => g.evidenceSource === "STAGE_BASELINE")?.excerpt).toBeNull();
});
