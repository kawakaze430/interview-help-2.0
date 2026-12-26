import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { DomainCaseStudySimRow } from "@/lib/prod/batch12-repositories";
import {
  CASE_STUDY_CATALOG,
  evaluateDomainCaseStudy,
  F57_CASES_PER_PACK,
  F57_EVENT_TYPE,
  getPackCatalog,
  handleF57Create,
  handleF57Delete,
  handleF57Get,
  handleF57List,
  handleF57Patch,
  handleF57Stream,
} from "@/lib/prod/f57-domain-case-study";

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
  DomainCaseStudySimRow,
  { readonly verticalPack: string; readonly packCatalogCount: number }
> {
  const store = new Map<string, DomainCaseStudySimRow>();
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
      input: CreateStateInput & { readonly verticalPack: string; readonly packCatalogCount: number },
    ) {
      const row: DomainCaseStudySimRow = {
        id: `f57-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        verticalPack: input.verticalPack,
        packCatalogCount: input.packCatalogCount,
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
      input: UpdateStateInput & { readonly verticalPack?: string; readonly packCatalogCount?: number },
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
      const next: DomainCaseStudySimRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        verticalPack: input.verticalPack ?? row.verticalPack,
        packCatalogCount: input.packCatalogCount ?? row.packCatalogCount,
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
  verticalPack: "PM_PRODUCT_SENSE" as const,
  caseId: "PM-01",
  candidateAnalysis:
    "Funnel analysis: cohort breakdown on iOS shows checkout drop. Run A/B experiment to protect retention and state the shipping fee tradeoff clearly.",
  elapsedMin: 20,
  simulateDegraded: false,
};

describe("R06-F57 Domain Case-Study Sim", () => {
  it("provides 3 vertical packs with 15 distinct cases each and scores exhibits with timer", () => {
    expect(getPackCatalog("PM_PRODUCT_SENSE")).toHaveLength(F57_CASES_PER_PACK);
    expect(getPackCatalog("CLINICAL_OSCE")).toHaveLength(F57_CASES_PER_PACK);
    expect(getPackCatalog("MBB_CONSULTING")).toHaveLength(F57_CASES_PER_PACK);

    const pmIds = new Set(CASE_STUDY_CATALOG.PM_PRODUCT_SENSE.map((c) => c.caseId));
    const medIds = new Set(CASE_STUDY_CATALOG.CLINICAL_OSCE.map((c) => c.caseId));
    const mbbIds = new Set(CASE_STUDY_CATALOG.MBB_CONSULTING.map((c) => c.caseId));
    expect(pmIds.size).toBe(15);
    expect(medIds.size).toBe(15);
    expect(mbbIds.size).toBe(15);

    const pmRes = evaluateDomainCaseStudy(VALID_PAYLOAD, false);
    expect(pmRes.packCatalogCount).toBe(15);
    expect(pmRes.totalCatalogCases).toBe(45);
    expect(pmRes.selectedCase.exhibits.length).toBeGreaterThanOrEqual(1);
    expect(pmRes.timerRemainingMin).toBe(15);
    expect(pmRes.timerExpired).toBe(false);
    expect(pmRes.matchedKeywords).toHaveLength(5);
    expect(pmRes.caseSnapshotSha256).toHaveLength(64);

    const medRes = evaluateDomainCaseStudy(
      {
        verticalPack: "CLINICAL_OSCE",
        caseId: "MED-01",
        candidateAnalysis: "Order stat ECG, troponin, give aspirin, consider differential and escalation.",
        elapsedMin: 25,
        simulateDegraded: false,
      },
      false,
    );
    expect(medRes.timerExpired).toBe(true);
    expect(medRes.timerRemainingMin).toBe(0);
    expect(medRes.selectedCase.exhibits[0]?.format).toBe("clinical_vitals");

    const mbbRes = evaluateDomainCaseStudy(
      {
        verticalPack: "MBB_CONSULTING",
        caseId: "MBB-01",
        candidateAnalysis: "EBITDA bridge: isolate mix, shrink, and pricing levers for the 90-day roadmap.",
        elapsedMin: 30,
        simulateDegraded: false,
      },
      false,
    );
    expect(mbbRes.matchedKeywords).toEqual(["ebitda", "mix", "shrink", "pricing", "roadmap"]);
  });

  it("enforces fail-closed auth 401/403 and Zod 400 validation", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF57List(
      new Request("https://app.test/api/v2/prod/domain-case-study"),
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

    const forbidden = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verticalPack: "UNKNOWN", candidateAnalysis: "short" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f57" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      packCatalogCount: number;
      version: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.packCatalogCount).toBe(15);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F57_EVENT_TYPE);

    const replay = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f57" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f57" },
        body: JSON.stringify({ ...VALID_PAYLOAD, verticalPack: "CLINICAL_OSCE", caseId: "MED-01" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const okPatch = await handleF57Patch(
      new Request(`https://app.test/api/v2/prod/domain-case-study/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "SUBMITTED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);

    const badVer = await handleF57Patch(
      new Request(`https://app.test/api/v2/prod/domain-case-study/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "GRADED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF57Stream(
      new Request(`https://app.test/api/v2/prod/domain-case-study/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF57Get(
      new Request(`https://app.test/api/v2/prod/domain-case-study/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF57Delete(
      new Request(`https://app.test/api/v2/prod/domain-case-study/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f57" },
        body: JSON.stringify({ ...VALID_PAYLOAD, elapsedMin: 12 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f57-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF57Create(
      new Request("https://app.test/api/v2/prod/domain-case-study", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f57-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("rejects mixed case and pack identities and closes at the clock boundary", async () => {
  const { CreateDomainCaseStudySchema } = await import("./f57-domain-case-study");
  expect(CreateDomainCaseStudySchema.safeParse({ ...VALID_PAYLOAD, caseId: "MED-01" }).success).toBe(false);
  expect(evaluateDomainCaseStudy({ ...VALID_PAYLOAD, elapsedMin: 35 }, false).timerExpired).toBe(true);
});

it("cites only text in the response and versions the scoring snapshot", () => {
  const a = evaluateDomainCaseStudy(VALID_PAYLOAD, false);
  const b = evaluateDomainCaseStudy({ ...VALID_PAYLOAD, candidateAnalysis: VALID_PAYLOAD.candidateAnalysis + " Continue." }, false);
  expect(a.rubricVersion).toBe("cases-1");
  expect(a.citedEvidence.length).toBe(5);
  expect(a.citedEvidence.every(c => VALID_PAYLOAD.candidateAnalysis.includes(c.quote))).toBe(true);
  expect(a.caseSnapshotSha256).not.toBe(b.caseSnapshotSha256);
});
