import { randomBytes, randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/total-comp-equity-offer-modeler/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/total-comp-equity-offer-modeler/[id]/stream/route";
import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/total-comp-equity-offer-modeler/route";
import * as shortItemRoute from "@/app/api/v2/prod/offer-modeler/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/offer-modeler/[id]/stream/route";
import * as shortCollectionRoute from "@/app/api/v2/prod/offer-modeler/route";
import {
  signProdBearerToken,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import {
  TenantResilienceController,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  OfferModelRow,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import {
  computeOfferModel,
  CreateOfferModelSchema,
  F04_EVENT_TYPE,
  F04_FEATURE_CODE,
  handleF04Create,
  handleF04Delete,
  handleF04Get,
  handleF04List,
  handleF04Patch,
  handleF04Stream,
  type F04HandlerDeps,
  type OfferModelResult,
} from "@/lib/prod/f04-offer-modeler";

class FakeOfferModelerRepo
  implements
    FeatureStateRepository<OfferModelRow, { totalCompAnnual: number; confidenceScore: number }>
{
  private readonly rows = new Map<string, OfferModelRow>();

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OfferModelRow | null> {
    for (const row of this.rows.values()) {
      if (row.tenantId === tenantId && row.idempotencyKey === idempotencyKey) {
        return row;
      }
    }
    return null;
  }

  async findById(tenantId: string, id: string): Promise<OfferModelRow | null> {
    const row = this.rows.get(id);
    if (!row || row.tenantId !== tenantId || row.deletedAt !== null) return null;
    return row;
  }

  async list(tenantId: string, limit = 50): Promise<OfferModelRow[]> {
    return Array.from(this.rows.values())
      .filter((r) => r.tenantId === tenantId && r.deletedAt === null)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, Math.min(Math.max(limit, 1), 100));
  }

  async create(
    input: CreateStateInput & { totalCompAnnual: number; confidenceScore: number },
  ): Promise<OfferModelRow> {
    const now = new Date();
    const row: OfferModelRow = {
      id: `offer_${randomUUID().slice(0, 12)}`,
      tenantId: input.tenantId,
      actorId: input.actorId,
      idempotencyKey: input.idempotencyKey,
      payloadHash: input.payloadHash,
      status: input.status,
      version: 1,
      totalCompAnnual: input.totalCompAnnual,
      confidenceScore: input.confidenceScore,
      payloadJson: input.payloadJson,
      resultJson: input.resultJson,
      auditChecksum: input.auditChecksum,
      degradedFallbackUsed: input.degradedFallbackUsed,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return row;
  }

  async updateWithVersion(
    input: UpdateStateInput & { totalCompAnnual?: number; confidenceScore?: number },
  ): Promise<OfferModelRow | null> {
    const existing = this.rows.get(input.id);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.deletedAt !== null ||
      existing.version !== input.expectedVersion
    ) {
      return null;
    }
    const updated: OfferModelRow = {
      ...existing,
      status: input.status,
      payloadHash: input.payloadHash,
      payloadJson: input.payloadJson,
      resultJson: input.resultJson,
      auditChecksum: input.auditChecksum,
      degradedFallbackUsed: input.degradedFallbackUsed,
      totalCompAnnual: input.totalCompAnnual ?? existing.totalCompAnnual,
      confidenceScore: input.confidenceScore ?? existing.confidenceScore,
      version: existing.version + 1,
      updatedAt: new Date(),
    };
    this.rows.set(updated.id, updated);
    return updated;
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const existing = this.rows.get(id);
    if (!existing || existing.tenantId !== tenantId || existing.deletedAt !== null) {
      return false;
    }
    this.rows.set(id, {
      ...existing,
      status: "ARCHIVED",
      deletedAt: new Date(),
      updatedAt: new Date(),
    });
    return true;
  }
}

class FakeUsageLedgerRepo implements ProdUsageLedgerRepository {
  readonly entries: Array<{
    tenantId: string;
    featureCode: string;
    resourceId: string;
    actorId: string;
    unitsConsumed: number;
  }> = [];

  async recordUsage(input: {
    tenantId: string;
    featureCode: string;
    resourceId: string;
    actorId: string;
    unitsConsumed: number;
  }): Promise<void> {
    this.entries.push(input);
  }

  async sumUsage(tenantId: string, featureCode: string): Promise<number> {
    return this.entries
      .filter((e) => e.tenantId === tenantId && e.featureCode === featureCode)
      .reduce((acc, e) => acc + e.unitsConsumed, 0);
  }
}

function createHarness(rateLimitCapacity = 60) {
  const bearerKey = randomBytes(32);
  const hmacKey = randomBytes(32);
  const repo = new FakeOfferModelerRepo();
  const usageLedger = new FakeUsageLedgerRepo();
  const resilience = new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0);

  const authDeps: Partial<ProdAuthDeps> = {
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => null,
    getSessionFn: async () => null,
    getBearerSigningKey: () => bearerKey,
  };

  const deps: F04HandlerDeps = {
    repo,
    usageLedger,
    authDeps,
    resilience,
    hmacKey,
  };

  function makeToken(tenantId: string, actorId: string, roles: readonly ProdRole[]): string {
    return signProdBearerToken(
      {
        tenantId,
        actorId,
        roles,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      bearerKey,
    );
  }

  return { deps, repo, usageLedger, resilience, hmacKey, makeToken };
}

const SAMPLE_PAYLOAD = {
  companyName: "Acme Cloud",
  roleTitle: "Staff Software Engineer",
  currency: "USD",
  baseSalary: 220_000,
  annualBonusPercent: 15,
  signOnBonusYear1: 40_000,
  signOnBonusYear2: 20_000,
  equityGrantTotal: 400_000,
  vestingSchedule: "standard" as const,
  effectiveTaxRate: 0.35,
  equityMultipliers: { bear: 0.5, base: 1.0, bull: 2.0 },
  sourceSpans: [
    {
      field: "baseSalary",
      sourceRef: "offer_letter.pdf#p1",
      snippet: "Base salary of $220,000 per year",
      verified: true,
    },
    {
      field: "equityGrantTotal",
      sourceRef: "offer_letter.pdf#p2",
      snippet: "RSU grant valued at $400,000 vesting over 4 years",
      verified: true,
    },
  ],
};

function makeJsonRequest(
  url: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  headers: Record<string, string> = {},
  body?: unknown,
): NextRequest {
  return new NextRequest(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("R06-F04 Total Comp & Equity Offer Modeler", () => {
  it("computes deterministic 4-year standard, backloaded, and custom vesting with bear/base/bull scenarios and grounding", () => {
    const standardParsed = CreateOfferModelSchema.parse(SAMPLE_PAYLOAD);
    const standard = computeOfferModel(standardParsed, false);

    expect(standard.vestingPercents).toEqual([25, 25, 25, 25]);
    expect(standard.annualBonusAmount).toBe(33_000);
    expect(standard.signOnTotal).toBe(60_000);
    expect(standard.signOnAmortizedAnnual).toBe(15_000);
    expect(standard.yearlySchedule).toHaveLength(4);
    expect(standard.yearlySchedule[0]?.grossTotalComp).toBe(393_000);
    expect(standard.yearlySchedule[1]?.grossTotalComp).toBe(373_000);
    expect(standard.yearlySchedule[2]?.grossTotalComp).toBe(353_000);
    expect(standard.yearlySchedule[3]?.grossTotalComp).toBe(353_000);

    // 4-year cash = (220k + 33k)*4 + 60k = 1,072,000
    // Base 4y equity = 400k -> 4y total = 1,472,000 -> annual = 368,000
    expect(standard.scenarios.base.annualizedGrossTotalComp).toBe(368_000);
    expect(standard.scenarios.base.annualizedNetTotalComp).toBe(239_200);
    expect(standard.scenarios.bear.annualizedGrossTotalComp).toBe(318_000);
    expect(standard.scenarios.bull.annualizedGrossTotalComp).toBe(468_000);
    expect(standard.totalCompAnnual).toBe(368_000);
    expect(standard.netCompAnnual).toBe(239_200);
    expect(standard.confidenceScore).toBe(70);
    expect(standard.grounding.verifiedSpanCount).toBe(2);
    expect(standard.grounding.groundedFields).toEqual(["baseSalary", "equityGrantTotal"]);
    expect(standard.grounding.sourceSpans[0]?.spanHash).toHaveLength(64);

    const backloaded = computeOfferModel(
      CreateOfferModelSchema.parse({ ...SAMPLE_PAYLOAD, vestingSchedule: "backloaded" }),
      false,
    );
    expect(backloaded.vestingPercents).toEqual([5, 15, 40, 40]);
    expect(backloaded.yearlySchedule[0]?.equityBase).toBe(20_000);
    expect(backloaded.yearlySchedule[3]?.equityBase).toBe(160_000);

    const custom = computeOfferModel(
      CreateOfferModelSchema.parse({
        ...SAMPLE_PAYLOAD,
        vestingSchedule: "custom",
        customVestingPercents: [10, 20, 30, 40],
      }),
      false,
    );
    expect(custom.vestingPercents).toEqual([10, 20, 30, 40]);
    expect(custom.yearlySchedule[0]?.equityBase).toBe(40_000);
    expect(custom.yearlySchedule[3]?.equityBase).toBe(160_000);
  });

  it("rejects malformed JSON and Zod validation errors with 400", async () => {
    const { deps, makeToken } = createHarness();
    const token = makeToken("tenant-a", "actor-1", ["member"]);

    const badJsonReq = new NextRequest("http://localhost/api/v2/prod/offer-modeler", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{not-valid-json",
    });
    const badJsonRes = await handleF04Create(badJsonReq, deps);
    expect(badJsonRes.status).toBe(400);
    expect(badJsonRes.headers.get("cache-control")).toBe("no-store");

    const invalidCustomVestingReq = makeJsonRequest(
      "http://localhost/api/v2/prod/offer-modeler",
      "POST",
      { authorization: `Bearer ${token}` },
      {
        ...SAMPLE_PAYLOAD,
        vestingSchedule: "custom",
        customVestingPercents: [10, 10, 10, 10],
      },
    );
    const invalidVestingRes = await handleF04Create(invalidCustomVestingReq, deps);
    expect(invalidVestingRes.status).toBe(400);
  });

  it("rejects unauthenticated requests and spoofed identity headers with 401", async () => {
    const { deps } = createHarness();

    const unauthReq = makeJsonRequest(
      "http://localhost/api/v2/prod/offer-modeler",
      "GET",
    );
    const unauthRes = await handleF04List(unauthReq, deps);
    expect(unauthRes.status).toBe(401);

    const spoofedReq = makeJsonRequest(
      "http://localhost/api/v2/prod/offer-modeler",
      "POST",
      {
        "x-actor-id": "spoofed-admin",
        "x-actor-roles": "owner,admin",
        "x-actor-permissions": "*",
        "x-roles": "owner",
        "x-tenant-id": "tenant-a",
      },
      SAMPLE_PAYLOAD,
    );
    const spoofedRes = await handleF04Create(spoofedReq, deps);
    expect(spoofedRes.status).toBe(401);
  });

  it("enforces RBAC 403 for insufficient roles and strict tenant isolation", async () => {
    const { deps, makeToken } = createHarness();
    const viewerToken = makeToken("tenant-a", "viewer-1", ["viewer"]);
    const coachToken = makeToken("tenant-a", "coach-1", ["coach"]);
    const memberA = makeToken("tenant-a", "member-a", ["member"]);
    const memberB = makeToken("tenant-b", "member-b", ["member"]);

    // Viewer cannot create
    const viewerCreateRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${viewerToken}` },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    expect(viewerCreateRes.status).toBe(403);

    // Tenant header mismatch returns 403
    const mismatchRes = await handleF04List(
      makeJsonRequest("http://localhost/api/v2/prod/offer-modeler", "GET", {
        authorization: `Bearer ${memberA}`,
        "x-tenant-id": "tenant-b",
      }),
      deps,
    );
    expect(mismatchRes.status).toBe(403);

    // Create under tenant-a
    const createdRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${memberA}` },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    expect(createdRes.status).toBe(201);
    const createdBody = (await createdRes.json()) as { record: OfferModelRow };

    // Coach cannot delete (requires owner/admin/member)
    const coachDeleteRes = await handleF04Delete(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${createdBody.record.id}`,
        "DELETE",
        { authorization: `Bearer ${coachToken}` },
      ),
      createdBody.record.id,
      deps,
    );
    expect(coachDeleteRes.status).toBe(403);

    // Tenant B cannot read Tenant A's record
    const crossTenantGet = await handleF04Get(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${createdBody.record.id}`,
        "GET",
        { authorization: `Bearer ${memberB}` },
      ),
      createdBody.record.id,
      deps,
    );
    expect(crossTenantGet.status).toBe(404);
  });

  it("supports 201 create, 200 idempotency replay, and 409 idempotency payload conflict", async () => {
    const { deps, makeToken } = createHarness();
    const token = makeToken("tenant-a", "member-1", ["member"]);

    const createRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        {
          authorization: `Bearer ${token}`,
          "idempotency-key": "idem-offer-001",
        },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("cache-control")).toBe("no-store");
    const first = (await createRes.json()) as {
      feature: string;
      replayed: boolean;
      record: OfferModelRow;
      event: { type: string };
    };
    expect(first.feature).toBe(F04_FEATURE_CODE);
    expect(first.replayed).toBe(false);
    expect(first.event.type).toBe(F04_EVENT_TYPE);

    // Replay same key + same payload -> 200
    const replayRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        {
          authorization: `Bearer ${token}`,
          "idempotency-key": "idem-offer-001",
        },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    expect(replayRes.status).toBe(200);
    expect(replayRes.headers.get("x-idempotency-replayed")).toBe("true");
    expect(replayRes.headers.get("cache-control")).toBe("no-store");
    const replayed = (await replayRes.json()) as { replayed: boolean; record: OfferModelRow };
    expect(replayed.replayed).toBe(true);
    expect(replayed.record.id).toBe(first.record.id);

    // Same key + different payload -> 409
    const conflictRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        {
          authorization: `Bearer ${token}`,
          "idempotency-key": "idem-offer-001",
        },
        { ...SAMPLE_PAYLOAD, baseSalary: 250_000 },
      ),
      deps,
    );
    expect(conflictRes.status).toBe(409);
  });

  it("enforces optimistic concurrency on PATCH and chains HMAC-SHA256 auditChecksums", async () => {
    const { deps, hmacKey, makeToken } = createHarness();
    const token = makeToken("tenant-a", "member-1", ["member"]);

    const createRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${token}` },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    const created = (await createRes.json()) as { record: OfferModelRow };

    // Missing expectedVersion -> 400
    const missingVersionRes = await handleF04Patch(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}`,
        "PATCH",
        { authorization: `Bearer ${token}` },
        { baseSalary: 240_000 },
      ),
      created.record.id,
      deps,
    );
    expect(missingVersionRes.status).toBe(400);

    // Valid PATCH with expectedVersion: 1 -> 200
    const patchRes = await handleF04Patch(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}`,
        "PATCH",
        { authorization: `Bearer ${token}` },
        { expectedVersion: 1, baseSalary: 240_000 },
      ),
      created.record.id,
      deps,
    );
    expect(patchRes.status).toBe(200);
    expect(patchRes.headers.get("cache-control")).toBe("no-store");
    const patched = (await patchRes.json()) as { record: OfferModelRow };
    expect(patched.record.version).toBe(2);
    expect(
      verifyChainedAuditChecksum(
        patched.record.auditChecksum,
        created.record.auditChecksum,
        "tenant-a",
        patched.record.status,
        patched.record.payloadHash,
        hmacKey,
      ),
    ).toBe(true);

    // Stale expectedVersion: 1 -> 409
    const staleRes = await handleF04Patch(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}`,
        "PATCH",
        { authorization: `Bearer ${token}` },
        { expectedVersion: 1, baseSalary: 260_000 },
      ),
      created.record.id,
      deps,
    );
    expect(staleRes.status).toBe(409);
  });

  it("performs soft DELETE, blocks 404 resurrection, and keeps usage ledger immutable", async () => {
    const { deps, usageLedger, makeToken } = createHarness();
    const token = makeToken("tenant-a", "owner-1", ["owner"]);

    const createRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${token}` },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    const created = (await createRes.json()) as { record: OfferModelRow };
    const usageBefore = await usageLedger.sumUsage("tenant-a", F04_FEATURE_CODE);
    expect(usageBefore).toBe(3); // 1 base unit + 2 source spans

    const delRes = await handleF04Delete(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}`,
        "DELETE",
        { authorization: `Bearer ${token}` },
      ),
      created.record.id,
      deps,
    );
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { deleted: boolean; usageRefunded: boolean };
    expect(delBody.deleted).toBe(true);
    expect(delBody.usageRefunded).toBe(false);

    // Usage ledger is immutable (never refunded)
    const usageAfter = await usageLedger.sumUsage("tenant-a", F04_FEATURE_CODE);
    expect(usageAfter).toBe(usageBefore);

    // Resurrection blocked across GET, PATCH, DELETE, and STREAM
    const getAfter = await handleF04Get(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}`,
        "GET",
        { authorization: `Bearer ${token}` },
      ),
      created.record.id,
      deps,
    );
    expect(getAfter.status).toBe(404);

    const patchAfter = await handleF04Patch(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}`,
        "PATCH",
        { authorization: `Bearer ${token}` },
        { expectedVersion: 1, baseSalary: 300_000 },
      ),
      created.record.id,
      deps,
    );
    expect(patchAfter.status).toBe(404);

    const deleteAgain = await handleF04Delete(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}`,
        "DELETE",
        { authorization: `Bearer ${token}` },
      ),
      created.record.id,
      deps,
    );
    expect(deleteAgain.status).toBe(404);

    const streamAfter = await handleF04Stream(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}/stream`,
        "GET",
        { authorization: `Bearer ${token}` },
      ),
      created.record.id,
      deps,
    );
    expect(streamAfter.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limiting and < 500ms degraded fallback", async () => {
    const { deps, resilience, makeToken } = createHarness(2);
    const token = makeToken("tenant-rate", "member-1", ["member"]);

    resilience.setDegraded("tenant-rate", true);

    const res1 = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${token}`, "idempotency-key": "rl-1" },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as { record: OfferModelRow };
    const result1 = body1.record.resultJson as OfferModelResult;
    expect(body1.record.status).toBe("DEGRADED_COMPLETED");
    expect(body1.record.degradedFallbackUsed).toBe(true);
    expect(result1.degradedFallbackUsed).toBe(true);
    expect(result1.latencyMs).toBeLessThan(500);

    const res2 = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${token}`, "idempotency-key": "rl-2" },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    expect(res2.status).toBe(201);

    const res3 = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${token}`, "idempotency-key": "rl-3" },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    expect(res3.status).toBe(429);
    expect(res3.headers.get("cache-control")).toBe("no-store");
  });

  it("streams CloudEvents over SSE with correct headers and event type", async () => {
    const { deps, makeToken } = createHarness();
    const token = makeToken("tenant-a", "member-1", ["member"]);

    const createRes = await handleF04Create(
      makeJsonRequest(
        "http://localhost/api/v2/prod/offer-modeler",
        "POST",
        { authorization: `Bearer ${token}` },
        SAMPLE_PAYLOAD,
      ),
      deps,
    );
    const created = (await createRes.json()) as { record: OfferModelRow };

    const streamRes = await handleF04Stream(
      makeJsonRequest(
        `http://localhost/api/v2/prod/offer-modeler/${created.record.id}/stream`,
        "GET",
        { authorization: `Bearer ${token}` },
      ),
      created.record.id,
      deps,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(streamRes.headers.get("cache-control")).toBe("no-store");

    const text = await streamRes.text();
    expect(text).toContain(`event: ${F04_EVENT_TYPE}`);
    expect(text).toContain("CHECKPOINT_VERIFIED");
    expect(text).toContain(created.record.auditChecksum);
  });

  it("maintains strict Next.js route export hygiene on both short and roadmap slug routes", () => {
    expect(Object.keys(shortCollectionRoute).sort()).toEqual(["GET", "POST", "runtime"]);
    expect(shortCollectionRoute.runtime).toBe("nodejs");

    expect(Object.keys(shortItemRoute).sort()).toEqual(["DELETE", "GET", "PATCH", "runtime"]);
    expect(shortItemRoute.runtime).toBe("nodejs");

    expect(Object.keys(shortStreamRoute).sort()).toEqual(["GET", "runtime"]);
    expect(shortStreamRoute.runtime).toBe("nodejs");

    expect(Object.keys(slugCollectionRoute).sort()).toEqual(["GET", "POST", "runtime"]);
    expect(slugCollectionRoute.runtime).toBe("nodejs");

    expect(Object.keys(slugItemRoute).sort()).toEqual(["DELETE", "GET", "PATCH", "runtime"]);
    expect(slugItemRoute.runtime).toBe("nodejs");

    expect(Object.keys(slugStreamRoute).sort()).toEqual(["GET", "runtime"]);
    expect(slugStreamRoute.runtime).toBe("nodejs");
  });
});
