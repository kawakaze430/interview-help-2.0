import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { JobClipperRow } from "@/lib/prod/batch02-repositories";

import {
  executeJobClipperPlan,
  F06_FEATURE_CODE,
  handleF06Create,
  handleF06Delete,
  handleF06Get,
  handleF06List,
  handleF06Patch,
  handleF06Stream,
  validateClipperUrl,
} from "./f06-job-clipper";

const TEST_HMAC = new Uint8Array(32).fill(42);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, JobClipperRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    JobClipperRow,
    { readonly sourceDomain: string; readonly estimatedMemoryMb: number }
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
      return Array.from(rows.values()).filter((r) => r.tenantId === tenantId && r.deletedAt === null);
    },
    async create(input: CreateStateInput & { sourceDomain: string; estimatedMemoryMb: number }) {
      const now = new Date();
      const row: JobClipperRow = {
        id: `f06-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        sourceDomain: input.sourceDomain,
        estimatedMemoryMb: input.estimatedMemoryMb,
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
      input: UpdateStateInput & { sourceDomain?: string; estimatedMemoryMb?: number },
    ) {
      const r = rows.get(input.id);
      if (!r || r.tenantId !== input.tenantId || r.deletedAt !== null || r.version !== input.expectedVersion) {
        return null;
      }
      const next: JobClipperRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        sourceDomain: input.sourceDomain ?? r.sourceDomain,
        estimatedMemoryMb: input.estimatedMemoryMb ?? r.estimatedMemoryMb,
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
      usage.push({ tenantId: u.tenantId, featureCode: u.featureCode, unitsConsumed: u.unitsConsumed });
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
    authorization: `Bearer ${signProdBearerToken({ tenantId, actorId, roles, exp: Math.floor(Date.now() / 1000) + 300 }, TEST_HMAC)}`,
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

describe("R06-F06 Browser Job Clipper Extension", () => {
  it("computes RRF fusion, R22 bitmap pre-filtering, predicate pushdown, and 512MB spill-to-disk", () => {
    const plan = executeJobClipperPlan(
      {
        jobUrl: "https://boards.greenhouse.io/acme/jobs/123",
        jobTitle: "Staff Distributed Systems Engineer",
        companyName: "Acme",
        queryText: "distributed systems",
        predicates: { remoteOnly: true, minSalaryUsd: 180_000, allowedAclMask: 0b0101 },
        federatedHits: [
          { docId: "d1", title: "Staff Eng", source: "greenhouse", rank: 1, aclBit: 0, salaryMinUsd: 210_000, remote: true },
          { docId: "d1", title: "Staff Eng", source: "linkedin", rank: 2, aclBit: 2, salaryMinUsd: 210_000, remote: true },
          { docId: "d2", title: "Blocked ACL", source: "lever", rank: 1, aclBit: 1, salaryMinUsd: 250_000, remote: true },
          { docId: "d3", title: "Onsite Only", source: "workday", rank: 1, aclBit: 0, salaryMinUsd: 220_000, remote: false },
        ],
        estimatedRowsToScan: 10_000_000,
        rrfK: 60,
        simulateDegraded: false,
      },
      "boards.greenhouse.io",
      false,
    );

    expect(plan.filteredOutByAcl).toBe(1);
    expect(plan.filteredOutByPredicate).toBe(1);
    expect(plan.fusedResults).toHaveLength(1);
    expect(plan.fusedResults[0]?.sources).toEqual(["greenhouse", "linkedin"]);
    expect(plan.spillToDiskActivated).toBe(true);
    expect(plan.estimatedMemoryMb).toBe(512);
  });

  it("blocks SSRF private/loopback/metadata URLs", () => {
    expect(validateClipperUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateClipperUrl("http://127.0.0.1:8080/internal").ok).toBe(false);
    expect(validateClipperUrl("https://jobs.lever.co/acme/1").ok).toBe(true);
  });

  it("enforces fail-closed auth, rejects spoofed headers, and blocks cross-tenant IDOR", async () => {
    const { deps, makeAuth } = createHarness();
    const unauth = await handleF06List(
      new Request("https://app.test/api/v2/prod/job-clipper", {
        headers: { "x-tenant-id": "spoof", "x-actor-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerCreate = await handleF06Create(
      new Request("https://app.test/api/v2/prod/job-clipper", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({ jobUrl: "https://jobs.lever.co/a/1", jobTitle: "SWE", companyName: "A" }),
      }),
      deps,
    );
    expect(viewerCreate.status).toBe(403);
  });

  it("supports full CRUD lifecycle: 201 create, 200 idempotent replay, 409 conflict, 200 PATCH, 409 stale version, 200 DELETE, 404 resurrection blocked, immutable ledger, SSE", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);

    const payload = {
      jobUrl: "https://jobs.ashbyhq.com/acme/role-1",
      jobTitle: "Principal Engineer",
      companyName: "Acme Corp",
      queryText: "principal",
    };

    const c1 = await handleF06Create(
      new Request("https://app.test/api/v2/prod/job-clipper", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f06-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as { id: string; version: number };

    const replay = await handleF06Create(
      new Request("https://app.test/api/v2/prod/job-clipper", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f06-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF06Create(
      new Request("https://app.test/api/v2/prod/job-clipper", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f06-1", ...authA },
        body: JSON.stringify({ ...payload, jobTitle: "Different Role" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF06Get(
      new Request(`https://app.test/api/v2/prod/job-clipper/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    const patchOk = await handleF06Patch(
      new Request(`https://app.test/api/v2/prod/job-clipper/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, jobTitle: "Distinguished Engineer" }),
      }),
      created.id,
      deps,
    );
    expect(patchOk.status).toBe(200);

    const patchStale = await handleF06Patch(
      new Request(`https://app.test/api/v2/prod/job-clipper/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, jobTitle: "Stale Update" }),
      }),
      created.id,
      deps,
    );
    expect(patchStale.status).toBe(409);

    const streamRes = await handleF06Stream(
      new Request(`https://app.test/api/v2/prod/job-clipper/${created.id}/stream`, { headers: authA }),
      created.id,
      deps,
    );
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toContain("com.vitatalent.r06.browser_job_clipper_extension.v1");

    const delRes = await handleF06Delete(
      new Request(`https://app.test/api/v2/prod/job-clipper/${created.id}`, { method: "DELETE", headers: authA }),
      created.id,
      deps,
    );
    expect(delRes.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F06_FEATURE_CODE)).toBe(1);

    const resurrect = await handleF06Create(
      new Request("https://app.test/api/v2/prod/job-clipper", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f06-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limiting and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);
    const first = await handleF06Create(
      new Request("https://app.test/api/v2/prod/job-clipper", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          jobUrl: "https://jobs.lever.co/acme/2",
          jobTitle: "Backend Eng",
          companyName: "Acme",
          simulateDegraded: true,
        }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { degradedFallbackUsed: boolean; latencyMs: number };
    expect(firstBody.degradedFallbackUsed).toBe(true);
    expect(firstBody.latencyMs).toBeLessThan(500);

    const limited = await handleF06List(
      new Request("https://app.test/api/v2/prod/job-clipper", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
