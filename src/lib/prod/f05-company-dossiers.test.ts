import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/company-interviewer-dossiers/route";
import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/company-interviewer-dossiers/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/company-interviewer-dossiers/[id]/stream/route";
import * as shortCollectionRoute from "@/app/api/v2/prod/company-dossiers/route";
import * as shortItemRoute from "@/app/api/v2/prod/company-dossiers/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/company-dossiers/[id]/stream/route";
import { hashApiKey, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CompanyDossierRow,
  CreateStateInput,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import {
  evaluateCompanyDossierPolicy,
  F05_EVENT_TYPE,
  F05_FEATURE_CODE,
  handleF05Create,
  handleF05Delete,
  handleF05Get,
  handleF05List,
  handleF05Patch,
  handleF05Stream,
  verifyDossierAuditChecksum,
  type CompanyDossierRepository,
  type CompanyDossierResult,
  type F05HandlerDeps,
} from "@/lib/prod/f05-company-dossiers";

const TEST_HMAC_KEY = new Uint8Array(32).fill(11);
const MEMBER_TENANT_A_KEY = "ih2_f05_member_a";
const VIEWER_TENANT_A_KEY = "ih2_f05_viewer_a";
const MEMBER_TENANT_B_KEY = "ih2_f05_member_b";

function createTestHarness(rateLimitCapacity = 10) {
  const rows: CompanyDossierRow[] = [];
  const usageRows: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];
  let seq = 1;

  const repo: CompanyDossierRepository = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return (
        rows.find((r) => r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) ?? null
      );
    },
    async findById(tenantId, id) {
      return (
        rows.find((r) => r.tenantId === tenantId && r.id === id && r.deletedAt === null) ?? null
      );
    },
    async list(tenantId, limit = 50) {
      return rows
        .filter((r) => r.tenantId === tenantId && r.deletedAt === null)
        .slice(0, limit);
    },
    async create(input: CreateStateInput & { companySlug: string; policyVerified: boolean }) {
      const now = new Date();
      const row: CompanyDossierRow = {
        id: `f05_${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        companySlug: input.companySlug,
        policyVerified: input.policyVerified,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { companySlug?: string; policyVerified?: boolean },
    ) {
      const idx = rows.findIndex(
        (r) =>
          r.id === input.id &&
          r.tenantId === input.tenantId &&
          r.version === input.expectedVersion &&
          r.deletedAt === null,
      );
      if (idx === -1) return null;
      const prev = rows[idx];
      const next: CompanyDossierRow = {
        ...prev,
        status: input.status,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        companySlug: input.companySlug ?? prev.companySlug,
        policyVerified: input.policyVerified ?? prev.policyVerified,
        version: prev.version + 1,
        updatedAt: new Date(),
      };
      rows[idx] = next;
      return next;
    },
    async softDelete(tenantId, id) {
      const idx = rows.findIndex(
        (r) => r.id === id && r.tenantId === tenantId && r.deletedAt === null,
      );
      if (idx === -1) return false;
      rows[idx] = { ...rows[idx], deletedAt: new Date(), status: "ARCHIVED" };
      return true;
    },
  };

  const usageLedger: ProdUsageLedgerRepository = {
    async recordUsage(input) {
      usageRows.push({
        tenantId: input.tenantId,
        featureCode: input.featureCode,
        unitsConsumed: input.unitsConsumed,
      });
    },
    async sumUsage(tenantId, featureCode) {
      return usageRows
        .filter((u) => u.tenantId === tenantId && u.featureCode === featureCode)
        .reduce((acc, u) => acc + u.unitsConsumed, 0);
    },
  };

  const authDeps: Partial<ProdAuthDeps> = {
    findApiKeyByHash: async (hash) => {
      if (hash === hashApiKey(MEMBER_TENANT_A_KEY)) {
        return {
          id: "key-a-member",
          tenantId: "tenant-a",
          actorId: "actor-a",
          roles: ["member"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(VIEWER_TENANT_A_KEY)) {
        return {
          id: "key-a-viewer",
          tenantId: "tenant-a",
          actorId: "actor-viewer",
          roles: ["viewer"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(MEMBER_TENANT_B_KEY)) {
        return {
          id: "key-b-member",
          tenantId: "tenant-b",
          actorId: "actor-b",
          roles: ["member"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      return null;
    },
    getSessionFn: async () => null,
  };

  const resilience = new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0);
  const deps: F05HandlerDeps = {
    repo,
    usageLedger,
    authDeps,
    resilience,
    hmacKey: TEST_HMAC_KEY,
  };

  return { deps, resilience, usageLedger };
}

const VALID_PAYLOAD = {
  companyName: "Northstar Systems",
  companySlug: "northstar-systems",
  targetRole: "Principal Distributed Systems Engineer",
  sources: [
    {
      id: "src-1",
      title: "Q3 Engineering Architecture Blog",
      url: "https://engineering.northstar.example.com/multi-region",
      isPublic: true,
      summary: "Migrated event pipelines to multi-region active-active; contact team@northstar.example.com.",
    },
  ],
  interviewers: [
    {
      name: "Priya Nair",
      role: "VP of Infrastructure",
      publicSourceUrls: ["https://engineering.northstar.example.com/authors/priya"],
      prepNotes: "Focuses on incident resilience and SLO budgets. Do not call 555-867-5309.",
    },
  ],
};

describe("R06-F05 Company & Interviewer Dossiers (100% production suite)", () => {
  it("exports ONLY valid Next.js route symbols on both short and roadmap slug routes", () => {
    const valid = new Set(["GET", "POST", "PATCH", "DELETE", "runtime"]);
    for (const mod of [
      shortCollectionRoute,
      shortItemRoute,
      shortStreamRoute,
      slugCollectionRoute,
      slugItemRoute,
      slugStreamRoute,
    ]) {
      const keys = Object.keys(mod);
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(valid.has(key)).toBe(true);
      }
    }
    expect(shortCollectionRoute.runtime).toBe("nodejs");
    expect(slugCollectionRoute.runtime).toBe("nodejs");
  });

  it("evaluates policy DAG deterministically, redacts PII, and enforces fail-closed public-source boundaries", () => {
    const clean = evaluateCompanyDossierPolicy(VALID_PAYLOAD, false);
    expect(clean.ok).toBe(true);
    if (!clean.ok) return;
    expect(clean.result.policyVerified).toBe(true);
    expect(clean.result.topologicalOrder).toEqual([
      "verify_public_sources",
      "redact_pii",
      "enforce_interviewer_boundary",
      "synthesize_prep_brief",
    ]);
    expect(clean.result.piiRedactionsCount).toBe(2);
    expect(clean.result.verifiedSources[0].sanitizedSummary).toContain("[REDACTED_EMAIL]");
    expect(clean.result.interviewerBriefs[0].sanitizedPrepNotes).toContain("[REDACTED_PHONE]");
    expect(clean.result.latencyMs).toBeLessThan(500);

    const privateSourceAttempt = evaluateCompanyDossierPolicy(
      {
        ...VALID_PAYLOAD,
        sources: [
          {
            id: "src-priv",
            title: "Internal Wiki",
            url: "https://wiki.northstar.internal/salaries",
            isPublic: false,
            summary: "Private HR notes.",
          },
        ],
      },
      false,
    );
    expect(privateSourceAttempt.ok).toBe(true);
    if (!privateSourceAttempt.ok) return;
    expect(privateSourceAttempt.result.policyVerified).toBe(false);
    expect(privateSourceAttempt.result.blockedSourcesCount).toBe(1);
    expect(privateSourceAttempt.result.verifiedSources).toHaveLength(0);
  });

  it("rejects unauthenticated and spoofed-header requests with 401 and wrong-role or cross-tenant headers with 403", async () => {
    const { deps } = createTestHarness();

    const unauth = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF05Create(unauth, deps)).status).toBe(401);

    const spoofed = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "tenant-a",
        "x-actor-id": "spoofed-admin",
        "x-actor-roles": "owner",
        "x-actor-permissions": "all",
        "x-roles": "admin",
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF05Create(spoofed, deps)).status).toBe(401);

    const viewerWrite = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": VIEWER_TENANT_A_KEY,
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF05Create(viewerWrite, deps)).status).toBe(403);

    const tenantHeaderMismatch = new NextRequest(
      "https://app.example.com/api/v2/prod/company-dossiers",
      {
        method: "GET",
        headers: {
          "x-api-key": MEMBER_TENANT_A_KEY,
          "x-tenant-id": "tenant-b",
        },
      },
    );
    expect((await handleF05List(tenantHeaderMismatch, deps)).status).toBe(403);
  });

  it("rejects malformed JSON, Zod validation errors, and cyclic policy DAGs with 400", async () => {
    const { deps } = createTestHarness();

    const badJson = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": MEMBER_TENANT_A_KEY },
      body: "{not-json",
    });
    expect((await handleF05Create(badJson, deps)).status).toBe(400);

    const badZod = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": MEMBER_TENANT_A_KEY },
      body: JSON.stringify({ ...VALID_PAYLOAD, companySlug: "Invalid Slug!" }),
    });
    expect((await handleF05Create(badZod, deps)).status).toBe(400);

    const cyclic = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": MEMBER_TENANT_A_KEY },
      body: JSON.stringify({
        ...VALID_PAYLOAD,
        policyRules: [
          {
            id: "rule_a",
            ruleType: "public_source_only",
            dependsOn: ["rule_b"],
            failClosed: true,
          },
          {
            id: "rule_b",
            ruleType: "pii_redaction",
            dependsOn: ["rule_a"],
            failClosed: true,
          },
        ],
      }),
    });
    const rCycle = await handleF05Create(cyclic, deps);
    expect(rCycle.status).toBe(400);
    const cycleBody = (await rCycle.json()) as {
      error: { code: string; cycleNodes: string[] };
    };
    expect(cycleBody.error.code).toBe("CYCLIC_POLICY_DAG");
    expect(cycleBody.error.cycleNodes).toEqual(["rule_a", "rule_b"]);
  });

  it("supports idempotent create (201/200/409), tamper-evident checksums, optimistic PATCH (200/409), cross-tenant isolation, SSE stream, and soft DELETE without refunding usage", async () => {
    const { deps, usageLedger } = createTestHarness();

    const makeCreateReq = (body: unknown, idemKey = "idem-f05-1") =>
      new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": MEMBER_TENANT_A_KEY,
          "idempotency-key": idemKey,
        },
        body: JSON.stringify(body),
      });

    const rCreate = await handleF05Create(makeCreateReq(VALID_PAYLOAD), deps);
    expect(rCreate.status).toBe(201);
    expect(rCreate.headers.get("cache-control")).toBe("no-store");
    const createdBody = (await rCreate.json()) as {
      feature: string;
      replayed: boolean;
      checksumVerified: boolean;
      record: CompanyDossierRow;
      event: { type: string; subject: string };
    };
    expect(createdBody.feature).toBe(F05_FEATURE_CODE);
    expect(createdBody.replayed).toBe(false);
    expect(createdBody.checksumVerified).toBe(true);
    expect(createdBody.event.type).toBe(F05_EVENT_TYPE);
    expect(verifyDossierAuditChecksum(createdBody.record, "GENESIS", TEST_HMAC_KEY)).toBe(true);
    expect(
      verifyDossierAuditChecksum(
        { ...createdBody.record, status: "TAMPERED" },
        "GENESIS",
        TEST_HMAC_KEY,
      ),
    ).toBe(false);

    const recordId = createdBody.record.id;
    const v1Checksum = createdBody.record.auditChecksum;

    // Idempotent replay -> 200
    const rReplay = await handleF05Create(makeCreateReq(VALID_PAYLOAD), deps);
    expect(rReplay.status).toBe(200);
    expect(rReplay.headers.get("x-idempotency-replayed")).toBe("true");
    expect(rReplay.headers.get("cache-control")).toBe("no-store");

    // Idempotency key conflict with different payload -> 409
    const rIdemConflict = await handleF05Create(
      makeCreateReq({ ...VALID_PAYLOAD, targetRole: "Staff SRE" }),
      deps,
    );
    expect(rIdemConflict.status).toBe(409);

    // Cross-tenant GET is isolated -> 404
    const crossTenantGet = new NextRequest(
      `https://app.example.com/api/v2/prod/company-dossiers/${recordId}`,
      {
        method: "GET",
        headers: { "x-api-key": MEMBER_TENANT_B_KEY },
      },
    );
    expect((await handleF05Get(crossTenantGet, recordId, deps)).status).toBe(404);

    // Optimistic PATCH with valid expectedVersion -> 200 and chained checksum
    const patchOk = new NextRequest(
      `https://app.example.com/api/v2/prod/company-dossiers/${recordId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-api-key": MEMBER_TENANT_A_KEY,
        },
        body: JSON.stringify({
          expectedVersion: 1,
          targetRole: "Distinguished Distributed Systems Engineer",
        }),
      },
    );
    const rPatchOk = await handleF05Patch(patchOk, recordId, deps);
    expect(rPatchOk.status).toBe(200);
    expect(rPatchOk.headers.get("cache-control")).toBe("no-store");
    const patchedBody = (await rPatchOk.json()) as {
      checksumVerified: boolean;
      record: CompanyDossierRow;
    };
    expect(patchedBody.checksumVerified).toBe(true);
    expect(patchedBody.record.version).toBe(2);
    expect(verifyDossierAuditChecksum(patchedBody.record, v1Checksum, TEST_HMAC_KEY)).toBe(true);

    // Optimistic PATCH with stale expectedVersion -> 409
    const patchStale = new NextRequest(
      `https://app.example.com/api/v2/prod/company-dossiers/${recordId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-api-key": MEMBER_TENANT_A_KEY,
        },
        body: JSON.stringify({
          expectedVersion: 1,
          targetRole: "Stale Role",
        }),
      },
    );
    expect((await handleF05Patch(patchStale, recordId, deps)).status).toBe(409);

    // SSE CloudEvents stream -> 200 text/event-stream
    const streamReq = new NextRequest(
      `https://app.example.com/api/v2/prod/company-dossiers/${recordId}/stream`,
      {
        method: "GET",
        headers: { "x-api-key": VIEWER_TENANT_A_KEY },
      },
    );
    const rStream = await handleF05Stream(streamReq, recordId, deps);
    expect(rStream.status).toBe(200);
    expect(rStream.headers.get("content-type")).toContain("text/event-stream");
    expect(rStream.headers.get("cache-control")).toBe("no-store");
    const sseText = await rStream.text();
    expect(sseText).toContain(`event: ${F05_EVENT_TYPE}`);
    expect(sseText).toContain("POLICY_CHECKPOINT_VERIFIED");

    // Soft DELETE -> 200, blocks resurrection, never refunds usage ledger
    const usageBeforeDelete = await usageLedger.sumUsage("tenant-a", F05_FEATURE_CODE);
    expect(usageBeforeDelete).toBe(2);

    const deleteReq = new NextRequest(
      `https://app.example.com/api/v2/prod/company-dossiers/${recordId}`,
      {
        method: "DELETE",
        headers: { "x-api-key": MEMBER_TENANT_A_KEY },
      },
    );
    const rDelete = await handleF05Delete(deleteReq, recordId, deps);
    expect(rDelete.status).toBe(200);
    const deleteBody = (await rDelete.json()) as { deleted: boolean; usageRefunded: boolean };
    expect(deleteBody.deleted).toBe(true);
    expect(deleteBody.usageRefunded).toBe(false);

    const usageAfterDelete = await usageLedger.sumUsage("tenant-a", F05_FEATURE_CODE);
    expect(usageAfterDelete).toBe(usageBeforeDelete);

    const getAfterDelete = new NextRequest(
      `https://app.example.com/api/v2/prod/company-dossiers/${recordId}`,
      {
        method: "GET",
        headers: { "x-api-key": MEMBER_TENANT_A_KEY },
      },
    );
    expect((await handleF05Get(getAfterDelete, recordId, deps)).status).toBe(404);

    const patchAfterDelete = new NextRequest(
      `https://app.example.com/api/v2/prod/company-dossiers/${recordId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-api-key": MEMBER_TENANT_A_KEY,
        },
        body: JSON.stringify({ expectedVersion: 2, targetRole: "Resurrection Attempt" }),
      },
    );
    expect((await handleF05Patch(patchAfterDelete, recordId, deps)).status).toBe(404);
  });

  it("enforces per-tenant 429 rate limits and < 500ms degraded fallback mode", async () => {
    const { deps, resilience } = createTestHarness(2);
    resilience.setDegraded("tenant-a", true);

    const req1 = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": MEMBER_TENANT_A_KEY,
        "idempotency-key": "idem-deg-1",
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    const r1 = await handleF05Create(req1, deps);
    expect(r1.status).toBe(201);
    const body1 = (await r1.json()) as {
      record: CompanyDossierRow;
      event: { data: CompanyDossierResult };
    };
    expect(body1.record.status).toBe("DEGRADED_COMPLETED");
    expect(body1.record.degradedFallbackUsed).toBe(true);
    expect(body1.event.data.degradedFallbackUsed).toBe(true);
    expect(body1.event.data.latencyMs).toBeLessThan(500);

    const req2 = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": MEMBER_TENANT_A_KEY,
        "idempotency-key": "idem-deg-2",
      },
      body: JSON.stringify({ ...VALID_PAYLOAD, companySlug: "northstar-cloud" }),
    });
    expect((await handleF05Create(req2, deps)).status).toBe(201);

    const req3 = new NextRequest("https://app.example.com/api/v2/prod/company-dossiers", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": MEMBER_TENANT_A_KEY,
        "idempotency-key": "idem-deg-3",
      },
      body: JSON.stringify({ ...VALID_PAYLOAD, companySlug: "northstar-ai" }),
    });
    const r429 = await handleF05Create(req3, deps);
    expect(r429.status).toBe(429);
  });
});
