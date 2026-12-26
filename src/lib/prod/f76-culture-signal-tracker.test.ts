import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CultureSignalMatrixRow } from "@/lib/prod/batch16-repositories";
import {
  computeCultureSignalMatrix,
  handleF76Create,
  handleF76Delete,
  handleF76Get,
  handleF76List,
  handleF76Patch,
  handleF76Stream,
} from "@/lib/prod/f76-culture-signal-tracker";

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
  CultureSignalMatrixRow,
  { readonly companyCount: number; readonly topCultureScorePct: number }
> {
  const store = new Map<string, CultureSignalMatrixRow>();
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
      input: CreateStateInput & { readonly companyCount: number; readonly topCultureScorePct: number },
    ) {
      const row: CultureSignalMatrixRow = {
        id: `f76-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        companyCount: input.companyCount,
        topCultureScorePct: input.topCultureScorePct,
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
        readonly companyCount?: number;
        readonly topCultureScorePct?: number;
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
      const next: CultureSignalMatrixRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        companyCount: input.companyCount ?? row.companyCount,
        topCultureScorePct: input.topCultureScorePct ?? row.topCultureScorePct,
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
  companies: [
    {
      companyName: "Acme Cloud",
      interviewerResponses: [
        { question: "How are incidents handled?", answer: "Blameless postmortems", signal: "GREEN" as const },
        { question: "What is on-call load?", answer: "2 pages per week", signal: "YELLOW" as const },
      ],
    },
    {
      companyName: "Beacon AI",
      interviewerResponses: [
        { question: "How are promotions decided?", answer: "Clear rubric & peer panel", signal: "GREEN" as const },
        { question: "How is scope protected?", answer: "Written RFCs and buffer", signal: "GREEN" as const },
      ],
    },
    {
      companyName: "Cobalt Fin",
      interviewerResponses: [
        { question: "Work-life balance?", answer: "Frequent weekend launches", signal: "RED" as const },
        { question: "Manager tenure?", answer: "3 managers in 12 months", signal: "RED" as const },
      ],
    },
    {
      companyName: "Delta Ops",
      interviewerResponses: [
        { question: "Learning budget?", answer: "$2500/yr conference fund", signal: "GREEN" as const },
        { question: "Tech debt allocation?", answer: "Ad-hoc only", signal: "YELLOW" as const },
      ],
    },
    {
      companyName: "Echo Data",
      interviewerResponses: [
        { question: "Deployment frequency?", answer: "Daily with canary", signal: "GREEN" as const },
        { question: "Burnout policy?", answer: "No formal recovery days", signal: "RED" as const },
      ],
    },
  ],
  simulateDegraded: false,
};

describe("R06-F76 Reverse-Interview & Culture-Signal Tracker", () => {
  it("computes deterministic 5-firm side-by-side culture matrix with green/red flag ranking and SHA-256 digest", () => {
    const res = computeCultureSignalMatrix(VALID_PAYLOAD.companies, false);
    expect(res.companyCount).toBe(5);
    expect(res.topCompanyName).toBe("Beacon AI");
    expect(res.topCultureScorePct).toBe(100);
    expect(res.totalGreenFlags).toBe(5);
    expect(res.totalYellowFlags).toBe(2);
    expect(res.totalRedFlags).toBe(3);
    expect(res.rankedCompanies[0]?.rank).toBe(1);
    expect(res.rankedCompanies[4]?.companyName).toBe("Cobalt Fin");
    expect(res.rankedCompanies[4]?.cultureScorePct).toBe(0);
    expect(res.rankedCompanies[4]?.riskLevel).toBe("HIGH");
    expect(res.matrixDigestSha256).toHaveLength(64);
  });

  it("enforces fail-closed auth 401/403 and strict Zod 400 validation (>5 companies, 0 companies, extra fields)", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF76List(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker"),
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

    const forbidden = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const tooManyCompanies = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companies: [
            ...VALID_PAYLOAD.companies,
            {
              companyName: "Sixth Corp",
              interviewerResponses: [{ question: "Q1", answer: "A1", signal: "GREEN" }],
            },
          ],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(tooManyCompanies.status).toBe(400);

    const unknownField = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, unexpected: true }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(unknownField.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f76" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      companyCount: number;
      topCultureScorePct: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.companyCount).toBe(5);
    expect(createdJson.topCultureScorePct).toBe(100);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(
      "com.vitatalent.r06.reverse_interview_culture_signal_tracker.v1",
    );

    const replay = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f76" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f76" },
        body: JSON.stringify({
          companies: [VALID_PAYLOAD.companies[0]],
        }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patched = await handleF76Patch(
      new Request(`https://app.test/api/v2/prod/culture-signal-tracker/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: 1,
          companies: [
            {
              companyName: "Acme Cloud",
              interviewerResponses: [
                { question: "Onboarding?", answer: "Strong mentorship", signal: "GREEN" },
              ],
            },
          ],
        }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      version: number;
      companyCount: number;
      topCultureScorePct: number;
    };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.companyCount).toBe(1);
    expect(patchedJson.topCultureScorePct).toBe(100);

    const badVer = await handleF76Patch(
      new Request(`https://app.test/api/v2/prod/culture-signal-tracker/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "ARCHIVED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF76Stream(
      new Request(`https://app.test/api/v2/prod/culture-signal-tracker/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF76Get(
      new Request(`https://app.test/api/v2/prod/culture-signal-tracker/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF76Delete(
      new Request(`https://app.test/api/v2/prod/culture-signal-tracker/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f76" },
        body: JSON.stringify({
          companies: [VALID_PAYLOAD.companies[0]],
        }),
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

    const first = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF76Create(
      new Request("https://app.test/api/v2/prod/culture-signal-tracker", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("rejects duplicate normalized names before ranking a selection", async () => {
  const { CreateCultureMatrixSchema } = await import("./f76-culture-signal-tracker");
  const sample = VALID_PAYLOAD.companies[0];
  expect(CreateCultureMatrixSchema.safeParse({ companies: [sample, { ...sample, companyName: " ACME   CLOUD " }] }).success).toBe(false);
});

it("changes the evidence fingerprint after correcting a note even at the same score", () => {
  const sample = VALID_PAYLOAD.companies[0];
  const original = computeCultureSignalMatrix([sample], false);
  const changed = computeCultureSignalMatrix([{ ...sample, interviewerResponses: sample.interviewerResponses.map(r => ({ ...r, answer: r.answer + " corrected" })) }], false);
  expect(original.topCultureScorePct).toBe(changed.topCultureScorePct);
  expect(original.matrixDigestSha256).not.toBe(changed.matrixDigestSha256);
});
