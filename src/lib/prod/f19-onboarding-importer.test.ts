import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { OnboardingProgressRow } from "@/lib/prod/batch04-repositories";

import {
  canTransitionOnboardingStage,
  evaluateOnboardingImport,
  F19_EVENT_TYPE,
  F19_FEATURE_CODE,
  F19_LCP_BUDGET_MS,
  handleF19Create,
  handleF19Delete,
  handleF19Get,
  handleF19List,
  handleF19Patch,
  handleF19Stream,
  resolveInteractiveTemplate,
} from "./f19-onboarding-importer";

const TEST_HMAC = new Uint8Array(32).fill(19);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, OnboardingProgressRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    OnboardingProgressRow,
    { readonly templateSlug: string; readonly completionPercent: number }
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
      input: CreateStateInput & { readonly templateSlug: string; readonly completionPercent: number },
    ) {
      const now = new Date();
      const row: OnboardingProgressRow = {
        id: `f19-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        templateSlug: input.templateSlug,
        completionPercent: input.completionPercent,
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
      input: UpdateStateInput & {
        readonly templateSlug?: string;
        readonly completionPercent?: number;
      },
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
      const next: OnboardingProgressRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        templateSlug: input.templateSlug ?? r.templateSlug,
        completionPercent: input.completionPercent ?? r.completionPercent,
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
    authorization: `Bearer ${signProdBearerToken(
      { tenantId, actorId, roles, exp: Math.floor(Date.now() / 1000) + 300 },
      TEST_HMAC,
    )}`,
  });

  return {
    deps: {
      repo,
      usageLedger,
      authDeps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0),
      hmacKey: TEST_HMAC,
    },
    usageLedger,
    makeAuth,
  };
}

describe("R06-F19 Zero-Friction Importer & Interactive Templates", () => {
  it("resolves interactive templates, maps CSV/JSON/Markdown fields deterministically, and checks LCP < 1.2s", () => {
    const resumeSpec = resolveInteractiveTemplate("resume");
    expect(resumeSpec.requiredFields).toContain("fullName");
    expect(resumeSpec.interactiveWidgets.length).toBeGreaterThanOrEqual(3);

    const csvRes = evaluateOnboardingImport(
      {
        templateSlug: "resume",
        sourceFormat: "csv",
        rawContent: "name,email_address,work_history,technical_skills\nAda,ada@example.com,Lead,TS",
        stage: "READY",
        fieldMappings: {},
        simulateDegraded: false,
      },
      false,
    );
    expect(csvRes.validationReport.isValid).toBe(true);
    expect(csvRes.validationReport.parsedRecordCount).toBe(1);
    expect(csvRes.validationReport.missingRequiredFields).toEqual([]);
    expect(csvRes.completionPercent).toBe(100);
    expect(csvRes.lcpReadiness.budgetMs).toBe(F19_LCP_BUDGET_MS);
    expect(csvRes.lcpReadiness.lcpCompliant).toBe(true);

    const jsonRes = evaluateOnboardingImport(
      {
        templateSlug: "star-bank",
        sourceFormat: "json",
        rawContent: JSON.stringify([
          {
            title: "Zero-Downtime Migration",
            context: "Legacy monolith",
            challenge: "Cutover under SLA",
            execution: "Dual-write shadow traffic",
            outcome: "99.99% uptime",
          },
        ]),
        stage: "PREVIEW",
        fieldMappings: {},
        simulateDegraded: false,
      },
      false,
    );
    expect(jsonRes.validationReport.isValid).toBe(true);
    expect(jsonRes.completionPercent).toBe(85);
    expect(jsonRes.nextStage).toBe("READY");

    const mdRes = evaluateOnboardingImport(
      {
        templateSlug: "target-role-matrix",
        sourceFormat: "markdown",
        rawContent:
          "| company | roleTitle | level | priority |\n| --- | --- | --- | --- |\n| Acme | Staff SWE | L6 | P0 |",
        stage: "MAP_FIELDS",
        fieldMappings: {},
        clientMeasuredLcpMs: 1450,
        simulateDegraded: false,
      },
      false,
    );
    expect(mdRes.validationReport.isValid).toBe(true);
    expect(mdRes.completionPercent).toBe(60);
    expect(mdRes.lcpReadiness.lcpCompliant).toBe(false);
  });

  it("enforces progressive disclosure state machine transitions", () => {
    expect(canTransitionOnboardingStage("UPLOAD", "MAP_FIELDS")).toBe(true);
    expect(canTransitionOnboardingStage("MAP_FIELDS", "PREVIEW")).toBe(true);
    expect(canTransitionOnboardingStage("PREVIEW", "READY")).toBe(true);
    expect(canTransitionOnboardingStage("UPLOAD", "PREVIEW")).toBe(false);
    expect(canTransitionOnboardingStage("UPLOAD", "READY")).toBe(false);
    expect(canTransitionOnboardingStage("READY", "UPLOAD")).toBe(false);
  });

  it("enforces fail-closed auth, rejects spoofed headers, blocks viewer writes, and validates Zod payloads", async () => {
    const { deps, makeAuth } = createHarness();
    const unauth = await handleF19List(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        headers: { "x-tenant-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerWrite = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({
          templateSlug: "resume",
          sourceFormat: "csv",
          rawContent: "fullName,email,experience,skills\nAda,ada@example.com,Staff,TS",
        }),
      }),
      deps,
    );
    expect(viewerWrite.status).toBe(403);

    const invalidPayload = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({
          templateSlug: "unknown-template",
          sourceFormat: "csv",
          rawContent: "",
        }),
      }),
      deps,
    );
    expect(invalidPayload.status).toBe(400);
  });

  it("handles full CRUD, progressive transitions, idempotency, optimistic lock, soft-delete resurrection block, ledger, IDOR, CloudEvents, and SSE", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);
    const payload = {
      templateSlug: "resume",
      sourceFormat: "csv",
      stage: "UPLOAD",
      rawContent: "fullName,email,experience,skills\nGrace Hopper,grace@example.com,Compiler Lead,COBOL",
    };

    const c1 = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f19-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      completionPercent: number;
      event: { specversion: string; type: string };
    };
    expect(created.completionPercent).toBe(25);
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F19_EVENT_TYPE);

    const replay = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f19-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f19-1", ...authA },
        body: JSON.stringify({ ...payload, templateSlug: "star-bank" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF19Get(
      new Request(`https://app.test/api/v2/prod/onboarding-importer/${created.id}`, {
        headers: authB,
      }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    // Reject skipping UPLOAD -> READY
    const skipStage = await handleF19Patch(
      new Request(`https://app.test/api/v2/prod/onboarding-importer/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, stage: "READY" }),
      }),
      created.id,
      deps,
    );
    expect(skipStage.status).toBe(400);

    // Valid transition UPLOAD -> MAP_FIELDS
    const pOk = await handleF19Patch(
      new Request(`https://app.test/api/v2/prod/onboarding-importer/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, stage: "MAP_FIELDS" }),
      }),
      created.id,
      deps,
    );
    expect(pOk.status).toBe(200);
    const patched = (await pOk.json()) as { version: number; completionPercent: number };
    expect(patched.version).toBe(2);
    expect(patched.completionPercent).toBe(60);

    // Stale expectedVersion -> 409
    const pStale = await handleF19Patch(
      new Request(`https://app.test/api/v2/prod/onboarding-importer/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, stage: "PREVIEW" }),
      }),
      created.id,
      deps,
    );
    expect(pStale.status).toBe(409);

    const sse = await handleF19Stream(
      new Request(`https://app.test/api/v2/prod/onboarding-importer/${created.id}/stream`, {
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(sse.status).toBe(200);
    expect(await sse.text()).toContain(F19_EVENT_TYPE);

    const del = await handleF19Delete(
      new Request(`https://app.test/api/v2/prod/onboarding-importer/${created.id}`, {
        method: "DELETE",
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F19_FEATURE_CODE)).toBe(1);

    // Soft-deleted record must return 404 on idempotency replay (even with different payload)
    const resurrectSame = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f19-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrectSame.status).toBe(404);

    const resurrectDiff = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f19-1", ...authA },
        body: JSON.stringify({ ...payload, templateSlug: "star-bank" }),
      }),
      deps,
    );
    expect(resurrectDiff.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limits and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);
    const ok = await handleF19Create(
      new Request("https://app.test/api/v2/prod/onboarding-importer", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          templateSlug: "resume",
          sourceFormat: "csv",
          rawContent: "fullName,email,experience,skills\nAlan,alan@example.com,Research,Math",
          simulateDegraded: true,
        }),
      }),
      deps,
    );
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { degradedFallbackUsed: boolean; latencyMs: number };
    expect(body.degradedFallbackUsed).toBe(true);
    expect(body.latencyMs).toBeLessThan(500);

    const limited = await handleF19List(
      new Request("https://app.test/api/v2/prod/onboarding-importer", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
