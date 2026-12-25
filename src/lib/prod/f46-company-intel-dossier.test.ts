import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CompanyIntelDossierRow } from "@/lib/prod/batch10-repositories";
import {
  compileCompanyIntelDossier,
  handleF46Create,
  handleF46Delete,
  handleF46Get,
  handleF46List,
  handleF46Patch,
  handleF46Stream,
} from "@/lib/prod/f46-company-intel-dossier";

const TEST_HMAC = new Uint8Array(32).fill(46);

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
  CompanyIntelDossierRow,
  { readonly companyTicker: string; readonly citedClaimsCount: number }
> {
  const store = new Map<string, CompanyIntelDossierRow>();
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
      input: CreateStateInput & { readonly companyTicker: string; readonly citedClaimsCount: number },
    ) {
      const row: CompanyIntelDossierRow = {
        id: `f46-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        companyTicker: input.companyTicker,
        citedClaimsCount: input.citedClaimsCount,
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
      input: UpdateStateInput & { readonly companyTicker?: string; readonly citedClaimsCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: CompanyIntelDossierRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        companyTicker: input.companyTicker ?? row.companyTicker,
        citedClaimsCount: input.citedClaimsCount ?? row.citedClaimsCount,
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
  companyName: "Stripe",
  companyTicker: "STRP",
  sources: [
    {
      url: "https://stripe.com/blog/distributed-ledger-architecture",
      kind: "eng_blog" as const,
      title: "Distributed Ledger Architecture",
      excerpt: "Stripe uses sharded PostgreSQL clusters with idempotent write-ahead ledgers.",
    },
    {
      url: "https://sec.gov/Archives/edgar/data/stripe-10k-risk-factors",
      kind: "sec_10k" as const,
      title: "10-K Risk Factors",
      excerpt: "Cross-border interchange compliance and multi-region payment resilience remain key risks.",
    },
  ],
  simulateDegraded: false,
};

describe("R06-F46 Company Eng-Blog & 10-K Dossier", () => {
  it("compiles 100% cited claims with SHA-256 manifest digest within <30s SLA", () => {
    const res = compileCompanyIntelDossier(VALID_PAYLOAD, false, 45);
    expect(res.citationCoveragePct).toBe(100);
    expect(res.allClaimsCitedVerified).toBe(true);
    expect(res.citedClaims).toHaveLength(2);
    expect(res.buildWithinSla).toBe(true);
    expect(res.citationManifestSha256).toHaveLength(64);
  });

  it("enforces fail-closed auth 401/403 and rejects private/SSRF source URLs with 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF46List(new Request("https://app.test/api/v2/prod/company-intel-dossier"), {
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

    const forbidden = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const ssrf = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          sources: [
            {
              url: "https://169.254.169.254/latest/meta-data",
              kind: "eng_blog",
              title: "Metadata",
              excerpt: "Internal metadata endpoint should be rejected.",
            },
          ],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(ssrf.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f46" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; citedClaimsCount: number; event: { specversion: string } };
    expect(createdJson.citedClaimsCount).toBe(2);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f46" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f46" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyTicker: "GOOG" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF46Patch(
      new Request(`https://app.test/api/v2/prod/company-intel-dossier/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "VERIFIED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF46Stream(
      new Request(`https://app.test/api/v2/prod/company-intel-dossier/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF46Get(
      new Request(`https://app.test/api/v2/prod/company-intel-dossier/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF46Delete(
      new Request(`https://app.test/api/v2/prod/company-intel-dossier/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f46" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyTicker: "META" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded cache fallback", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_CACHE");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF46Create(
      new Request("https://app.test/api/v2/prod/company-intel-dossier", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
