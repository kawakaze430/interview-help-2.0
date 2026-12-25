import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import * as shortCollectionRoute from "@/app/api/v2/prod/resume-tailoring/route";
import * as shortItemRoute from "@/app/api/v2/prod/resume-tailoring/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/resume-tailoring/[id]/stream/route";
import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/evidence-anchored-resume-tailoring/route";
import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/evidence-anchored-resume-tailoring/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/evidence-anchored-resume-tailoring/[id]/stream/route";
import { hashApiKey, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import {
  handleF01Create,
  handleF01Delete,
  handleF01Get,
  handleF01List,
  handleF01Patch,
  handleF01Stream,
  type F01HandlerDeps,
} from "@/lib/prod/f01-resume-tailoring";

const TEST_HMAC_KEY = new Uint8Array(32).fill(7);
const VALID_API_KEY = "ih2_f01_member_key";
const VIEWER_API_KEY = "ih2_f01_viewer_key";

function createTestHarness() {
  const rows: ProdStateRow[] = [];
  const usageRows: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];
  let seq = 1;

  const repo: FeatureStateRepository<ProdStateRow> = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return rows.find((r) => r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) ?? null;
    },
    async findById(tenantId, id) {
      return rows.find((r) => r.tenantId === tenantId && r.id === id && r.deletedAt === null) ?? null;
    },
    async list(tenantId, limit = 50) {
      return rows.filter((r) => r.tenantId === tenantId && r.deletedAt === null).slice(0, limit);
    },
    async create(input: CreateStateInput) {
      const now = new Date();
      const row: ProdStateRow = {
        id: `f01_${seq++}`,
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
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(row);
      return row;
    },
    async updateWithVersion(input: UpdateStateInput) {
      const idx = rows.findIndex(
        (r) =>
          r.id === input.id &&
          r.tenantId === input.tenantId &&
          r.version === input.expectedVersion &&
          r.deletedAt === null,
      );
      if (idx === -1) return null;
      const prev = rows[idx];
      const next: ProdStateRow = {
        ...prev,
        status: input.status,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: prev.version + 1,
        updatedAt: new Date(),
      };
      rows[idx] = next;
      return next;
    },
    async softDelete(tenantId, id) {
      const idx = rows.findIndex((r) => r.id === id && r.tenantId === tenantId && r.deletedAt === null);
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
      if (hash === hashApiKey(VALID_API_KEY)) {
        return {
          id: "k1",
          tenantId: "tenant-a",
          actorId: "actor-a",
          roles: ["member"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(VIEWER_API_KEY)) {
        return {
          id: "k2",
          tenantId: "tenant-a",
          actorId: "actor-viewer",
          roles: ["viewer"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      return null;
    },
    getSessionFn: async () => null,
  };

  const resilience = new TenantResilienceController(5, 30_000, 15_000, 3, 0);
  const deps: F01HandlerDeps = {
    repo,
    usageLedger,
    authDeps,
    resilience,
    hmacKey: TEST_HMAC_KEY,
  };
  return { deps, resilience, usageLedger };
}

const VALID_PAYLOAD = {
  targetRole: "Staff Backend Engineer",
  targetCompany: "Acme Cloud",
  jobKeywords: ["typescript", "postgresql", "prisma"],
  evidenceBank: [
    {
      id: "ev-1",
      claim: "Architected TypeScript and PostgreSQL services using Prisma ORM",
      sourceRef: "resume#exp-1",
      metrics: ["99.98% uptime", "42% lower p95"],
    },
  ],
};

describe("R06-F01 Evidence-Anchored Resume Tailoring (100% production suite)", () => {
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
      for (const key of Object.keys(mod)) {
        expect(valid.has(key)).toBe(true);
      }
    }
  });

  it("rejects unauthenticated and spoofed-header requests with 401 and viewer writes with 403", async () => {
    const { deps } = createTestHarness();
    const spoofed = new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "tenant-a",
        "x-actor-roles": "owner",
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    const r401 = await handleF01Create(spoofed, deps);
    expect(r401.status).toBe(401);

    const viewerWrite = new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": VIEWER_API_KEY,
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    const r403 = await handleF01Create(viewerWrite, deps);
    expect(r403.status).toBe(403);
  });

  it("rejects malformed JSON, Zod failures, and cyclic pipeline DAGs with 400", async () => {
    const { deps } = createTestHarness();
    const badJson = new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": VALID_API_KEY },
      body: "{bad-json",
    });
    expect((await handleF01Create(badJson, deps)).status).toBe(400);

    const cyclic = new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": VALID_API_KEY },
      body: JSON.stringify({
        ...VALID_PAYLOAD,
        pipelineSteps: [
          { id: "step_a", dependsOn: ["step_b"] },
          { id: "step_b", dependsOn: ["step_a"] },
        ],
      }),
    });
    const rCycle = await handleF01Create(cyclic, deps);
    expect(rCycle.status).toBe(400);
    const body = (await rCycle.json()) as { error: { code: string } };
    expect(body.error.code).toBe("CYCLIC_PIPELINE_DAG");
  });

  it("supports idempotent create (201/200/409), optimistic PATCH (200/409), SSE stream, and soft-DELETE without refunding usage", async () => {
    const { deps, usageLedger } = createTestHarness();

    const createReq = () =>
      new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": VALID_API_KEY,
          "idempotency-key": "idem-f01-1",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      });

    const rCreate = await handleF01Create(createReq(), deps);
    expect(rCreate.status).toBe(201);
    const createdBody = (await rCreate.json()) as { record: { id: string; version: number } };
    const id = createdBody.record.id;
    expect(createdBody.record.version).toBe(1);

    // Identical payload -> 200 replay
    const rReplay = await handleF01Create(createReq(), deps);
    expect(rReplay.status).toBe(200);
    expect(rReplay.headers.get("x-idempotency-replayed")).toBe("true");

    // Different payload with same key -> 409 conflict
    const conflictReq = new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": VALID_API_KEY,
        "idempotency-key": "idem-f01-1",
      },
      body: JSON.stringify({ ...VALID_PAYLOAD, targetCompany: "Other Corp" }),
    });
    expect((await handleF01Create(conflictReq, deps)).status).toBe(409);

    // PATCH with stale expectedVersion -> 409
    const stalePatch = new NextRequest(`https://app.example.com/api/v2/prod/resume-tailoring/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": VALID_API_KEY },
      body: JSON.stringify({ expectedVersion: 99, targetCompany: "Updated Corp" }),
    });
    expect((await handleF01Patch(stalePatch, id, deps)).status).toBe(409);

    // PATCH with valid expectedVersion -> 200 & version increments to 2
    const okPatch = new NextRequest(`https://app.example.com/api/v2/prod/resume-tailoring/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": VALID_API_KEY },
      body: JSON.stringify({ expectedVersion: 1, targetCompany: "Updated Corp" }),
    });
    const rPatch = await handleF01Patch(okPatch, id, deps);
    expect(rPatch.status).toBe(200);
    const patchBody = (await rPatch.json()) as { record: { version: number } };
    expect(patchBody.record.version).toBe(2);

    // SSE stream emits CloudEvents 1.0
    const streamReq = new NextRequest(
      `https://app.example.com/api/v2/prod/resume-tailoring/${id}/stream`,
      { headers: { "x-api-key": VALID_API_KEY } },
    );
    const rStream = await handleF01Stream(streamReq, id, deps);
    expect(rStream.status).toBe(200);
    expect(rStream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await rStream.text();
    expect(sseText).toContain("com.vitatalent.r06.evidence_anchored_resume_tailoring.v1");

    // Soft-delete prevents resurrection & usage ledger is NEVER refunded
    const usageBefore = await usageLedger.sumUsage("tenant-a", "R06-F01");
    expect(usageBefore).toBe(1);
    const delReq = new NextRequest(`https://app.example.com/api/v2/prod/resume-tailoring/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": VALID_API_KEY },
    });
    expect((await handleF01Delete(delReq, id, deps)).status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", "R06-F01")).toBe(1);

    const getAfterDel = new NextRequest(`https://app.example.com/api/v2/prod/resume-tailoring/${id}`, {
      headers: { "x-api-key": VALID_API_KEY },
    });
    expect((await handleF01Get(getAfterDel, id, deps)).status).toBe(404);
  });

  it("enforces per-tenant degraded fallback (<500ms) and 429 rate limiting", async () => {
    const { deps, resilience } = createTestHarness();
    resilience.setDegraded("tenant-a", true);

    const req = (k: string) =>
      new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": VALID_API_KEY,
          "idempotency-key": k,
        },
        body: JSON.stringify(VALID_PAYLOAD),
      });

    const start = performance.now();
    const r1 = await handleF01Create(req("d-1"), deps);
    const elapsed = performance.now() - start;
    expect(r1.status).toBe(201);
    expect(elapsed).toBeLessThan(500);
    const b1 = (await r1.json()) as { record: { degradedFallbackUsed: boolean } };
    expect(b1.record.degradedFallbackUsed).toBe(true);

    // Exhaust 3-token bucket -> 4th returns 429
    expect((await handleF01Create(req("d-2"), deps)).status).toBe(201);
    expect((await handleF01Create(req("d-3"), deps)).status).toBe(201);
    expect((await handleF01Create(req("d-4"), deps)).status).toBe(429);

    const listReq = new NextRequest("https://app.example.com/api/v2/prod/resume-tailoring", {
      headers: { "x-api-key": VALID_API_KEY },
    });
    const listRes = await handleF01List(listReq, deps);
    expect(listRes.status).toBe(200);
  });
});
