import { describe, expect, it } from "vitest";

import * as shortCollectionRoute from "@/app/api/v2/prod/ats-scorer/route";
import * as shortItemRoute from "@/app/api/v2/prod/ats-scorer/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/ats-scorer/[id]/stream/route";
import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/multi-factor-ats-fit-scorer/route";
import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/multi-factor-ats-fit-scorer/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/multi-factor-ats-fit-scorer/[id]/stream/route";
import { hashApiKey, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import {
  TenantResilienceController,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import type {
  AtsScoreRow,
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import {
  AtsBackpressureError,
  computeAtsFitScore,
  F02_CLOUDEVENT_TYPE,
  F02_FEATURE_CODE,
  handleF02Create,
  handleF02Delete,
  handleF02Get,
  handleF02List,
  handleF02Patch,
  handleF02Stream,
  type AtsScoreResult,
  type F02HandlerDeps,
} from "@/lib/prod/f02-ats-scorer";

const TEST_SIGNING_KEY = new Uint8Array(32).fill(19);
const TEST_AUDIT_HMAC_KEY = new Uint8Array(32).fill(7);
const FIXED_NOW = new Date("2026-12-18T12:00:00.000Z");

const TENANT_A_MEMBER_KEY = "ih2_test_tenant_a_member_001";
const TENANT_A_VIEWER_KEY = "ih2_test_tenant_a_viewer_001";
const TENANT_B_MEMBER_KEY = "ih2_test_tenant_b_member_001";

class FakeAtsRepo
  implements FeatureStateRepository<AtsScoreRow, { overallScore: number; cacheHit: boolean }>
{
  private readonly rows: AtsScoreRow[] = [];
  private seq = 0;

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AtsScoreRow | null> {
    return (
      this.rows.find((r) => r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) ??
      null
    );
  }

  async findById(tenantId: string, id: string): Promise<AtsScoreRow | null> {
    return (
      this.rows.find(
        (r) => r.tenantId === tenantId && r.id === id && r.deletedAt === null,
      ) ?? null
    );
  }

  async list(tenantId: string, limit = 50): Promise<AtsScoreRow[]> {
    return this.rows
      .filter((r) => r.tenantId === tenantId && r.deletedAt === null)
      .slice()
      .reverse()
      .slice(0, limit);
  }

  async create(
    input: CreateStateInput & { overallScore: number; cacheHit: boolean },
  ): Promise<AtsScoreRow> {
    this.seq += 1;
    const now = new Date(FIXED_NOW.getTime() + this.seq * 1000);
    const row: AtsScoreRow = {
      id: `ats_${this.seq}`,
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
      overallScore: input.overallScore,
      cacheHit: input.cacheHit,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(row);
    return row;
  }

  async updateWithVersion(
    input: UpdateStateInput & { overallScore?: number; cacheHit?: boolean },
  ): Promise<AtsScoreRow | null> {
    const idx = this.rows.findIndex(
      (r) =>
        r.id === input.id &&
        r.tenantId === input.tenantId &&
        r.version === input.expectedVersion &&
        r.deletedAt === null,
    );
    if (idx === -1) return null;
    const prev = this.rows[idx];
    const updated: AtsScoreRow = {
      ...prev,
      status: input.status,
      payloadHash: input.payloadHash,
      payloadJson: input.payloadJson,
      resultJson: input.resultJson,
      auditChecksum: input.auditChecksum,
      degradedFallbackUsed: input.degradedFallbackUsed,
      overallScore: input.overallScore ?? prev.overallScore,
      cacheHit: input.cacheHit ?? prev.cacheHit,
      version: prev.version + 1,
      updatedAt: new Date(prev.updatedAt.getTime() + 1000),
    };
    this.rows[idx] = updated;
    return updated;
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const idx = this.rows.findIndex(
      (r) => r.id === id && r.tenantId === tenantId && r.deletedAt === null,
    );
    if (idx === -1) return false;
    const prev = this.rows[idx];
    this.rows[idx] = {
      ...prev,
      deletedAt: new Date(prev.updatedAt.getTime() + 1000),
      status: "ARCHIVED",
    };
    return true;
  }
}

class FakeUsageLedger implements ProdUsageLedgerRepository {
  public readonly entries: Array<{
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
      .reduce((acc, item) => acc + item.unitsConsumed, 0);
  }
}

function makeAuthDeps(): Partial<ProdAuthDeps> {
  const keyMap = new Map<
    string,
    {
      id: string;
      tenantId: string;
      actorId: string;
      roles: string[];
      revokedAt: Date | null;
      expiresAt: Date | null;
    }
  >([
    [
      hashApiKey(TENANT_A_MEMBER_KEY),
      {
        id: "key_a_member",
        tenantId: "tenant-alpha",
        actorId: "actor-a-1",
        roles: ["member", "coach"],
        revokedAt: null,
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      },
    ],
    [
      hashApiKey(TENANT_A_VIEWER_KEY),
      {
        id: "key_a_viewer",
        tenantId: "tenant-alpha",
        actorId: "actor-a-viewer",
        roles: ["viewer"],
        revokedAt: null,
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      },
    ],
    [
      hashApiKey(TENANT_B_MEMBER_KEY),
      {
        id: "key_b_member",
        tenantId: "tenant-beta",
        actorId: "actor-b-1",
        roles: ["member"],
        revokedAt: null,
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      },
    ],
  ]);

  return {
    findApiKeyByHash: async (lookupHash) => keyMap.get(lookupHash) ?? null,
    findSessionMembership: async () => null,
    getSessionFn: async () => null,
    getBearerSigningKey: () => TEST_SIGNING_KEY,
    now: () => FIXED_NOW,
  };
}

function makeHarness(resilience = new TenantResilienceController()): {
  repo: FakeAtsRepo;
  usageLedger: FakeUsageLedger;
  resilience: TenantResilienceController;
  deps: F02HandlerDeps;
} {
  const repo = new FakeAtsRepo();
  const usageLedger = new FakeUsageLedger();
  const deps: F02HandlerDeps = {
    repo,
    usageLedger,
    resilience,
    authDeps: makeAuthDeps(),
    auditHmacKey: TEST_AUDIT_HMAC_KEY,
  };
  return { repo, usageLedger, resilience, deps };
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    candidateId: "cand-101",
    jobId: "job-202",
    resumeText: [
      "Jane Engineer - jane@example.com - github.com/jane",
      "Experience",
      "- Built distributed TypeScript and Next.js APIs serving 45% higher throughput.",
      "- Designed PostgreSQL and Prisma schemas reducing p99 latency by 38%.",
      "- Led Kubernetes observability and CI/CD pipelines across 12 microservices.",
      "Skills: TypeScript, Next.js, PostgreSQL, Prisma, Kubernetes, GraphQL",
      "Education: B.S. Computer Science",
    ].join("\n"),
    jobDescriptionText:
      "Seeking a Senior Software Engineer with deep TypeScript, Next.js, PostgreSQL, Prisma, and Kubernetes experience building scalable cloud platforms.",
    targetKeywords: ["TypeScript", "Next.js", "PostgreSQL", "Kubernetes"],
    requiredSkills: ["TypeScript", "PostgreSQL", "Prisma", "Kubernetes"],
    candidateSkills: ["TypeScript", "Next.js", "PostgreSQL", "Prisma", "Kubernetes"],
    candidateYearsExperience: 6,
    targetMinYearsExperience: 5,
    candidateSeniority: "senior",
    targetSeniority: "senior",
    formattingSignals: {
      hasStandardHeadings: true,
      usesTablesOrColumns: false,
      hasContactInfo: true,
      wordCount: 520,
      bulletCount: 10,
      quantifiedBulletCount: 6,
    },
    ...overrides,
  };
}

function makeRequest(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Request {
  return new Request(url, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...init.headers,
    },
    body: init.body,
  });
}

describe("R06-F02 Multi-Factor ATS Fit Scorer", () => {
  it("rejects 401 unauthenticated and spoofed-only identity headers", async () => {
    const { deps } = makeHarness();

    const unauthRes = await handleF02List(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer"),
      deps,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("cache-control")).toBe("no-store");

    const spoofedRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: {
          "x-tenant-id": "tenant-alpha",
          "x-actor-id": "spoofed-admin",
          "x-actor-roles": "owner,admin",
          "x-actor-permissions": "*",
          "x-roles": "owner",
        },
        body: JSON.stringify(validPayload()),
      }),
      deps,
    );
    expect(spoofedRes.status).toBe(401);
    const spoofBody = (await spoofedRes.json()) as { error: { code: string } };
    expect(spoofBody.error.code).toBe("UNAUTHENTICATED");
  });

  it("enforces 403 RBAC role checks and cross-tenant isolation", async () => {
    const { deps } = makeHarness();

    const viewerCreateRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_VIEWER_KEY },
        body: JSON.stringify(validPayload()),
      }),
      deps,
    );
    expect(viewerCreateRes.status).toBe(403);
    const viewerBody = (await viewerCreateRes.json()) as { error: { code: string } };
    expect(viewerBody.error.code).toBe("FORBIDDEN_ROLE");

    const crossHeaderRes = await handleF02List(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        headers: {
          "x-api-key": TENANT_A_MEMBER_KEY,
          "x-tenant-id": "tenant-beta",
        },
      }),
      deps,
    );
    expect(crossHeaderRes.status).toBe(403);
    const crossHeaderBody = (await crossHeaderRes.json()) as { error: { code: string } };
    expect(crossHeaderBody.error.code).toBe("TENANT_HEADER_MISMATCH");

    const createdRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify(validPayload()),
      }),
      deps,
    );
    expect(createdRes.status).toBe(201);
    const createdJson = (await createdRes.json()) as { data: { id: string } };

    const tenantBGet = await handleF02Get(
      makeRequest(`https://app.example.com/api/v2/prod/ats-scorer/${createdJson.data.id}`, {
        headers: { "x-api-key": TENANT_B_MEMBER_KEY },
      }),
      createdJson.data.id,
      deps,
    );
    expect(tenantBGet.status).toBe(404);
  });

  it("returns 400 for malformed JSON, Zod validation failures, invalid limit, and >250 backpressure limit", async () => {
    const { deps } = makeHarness();

    const badJsonRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: "{not-valid-json",
      }),
      deps,
    );
    expect(badJsonRes.status).toBe(400);
    const badJsonBody = (await badJsonRes.json()) as { error: { code: string } };
    expect(badJsonBody.error.code).toBe("INVALID_JSON");

    const badSchemaRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify({ resumeText: "too short" }),
      }),
      deps,
    );
    expect(badSchemaRes.status).toBe(400);
    const badSchemaBody = (await badSchemaRes.json()) as { error: { code: string } };
    expect(badSchemaBody.error.code).toBe("VALIDATION_ERROR");

    const overLimitKeywords = Array.from({ length: 130 }, (_, i) => `kw-${i}`);
    const overLimitSkills = Array.from({ length: 130 }, (_, i) => `skill-${i}`);
    const backpressureRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify(
          validPayload({
            targetKeywords: overLimitKeywords,
            requiredSkills: overLimitSkills,
          }),
        ),
      }),
      deps,
    );
    expect(backpressureRes.status).toBe(400);

    const badLimitRes = await handleF02List(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer?limit=999", {
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
      }),
      deps,
    );
    expect(badLimitRes.status).toBe(400);

    expect(() =>
      computeAtsFitScore({
        resumeText: "Experienced engineer building scalable TypeScript web applications.",
        jobDescriptionText: "Looking for experienced engineer building TypeScript services.",
        targetKeywords: overLimitKeywords,
        requiredSkills: overLimitSkills,
        candidateSkills: [],
        candidateYearsExperience: 5,
        targetMinYearsExperience: 3,
        candidateSeniority: "senior",
        targetSeniority: "senior",
      }),
    ).toThrow(AtsBackpressureError);
  });

  it("handles 201 create, deterministic scoring, HMAC audit chain, 200 idempotency replay, and 409 payload conflict", async () => {
    const { deps, usageLedger } = makeHarness();
    const body = validPayload();

    const createRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: {
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": "idem-f02-001",
        },
        body: JSON.stringify(body),
      }),
      deps,
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("cache-control")).toBe("no-store");

    const createdJson = (await createRes.json()) as {
      data: {
        id: string;
        tenantId: string;
        status: string;
        payloadHash: string;
        auditChecksum: string;
        overallScore: number;
        result: AtsScoreResult;
      };
      idempotentReplay: boolean;
      event: { type: string; specversion: string };
      meta: { latencyMs: number; featureCode: string };
    };
    expect(createdJson.idempotentReplay).toBe(false);
    expect(createdJson.data.overallScore).toBe(100);
    expect(createdJson.data.result.fitBand).toBe("STRONG_FIT");
    expect(createdJson.event.type).toBe(F02_CLOUDEVENT_TYPE);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.meta.featureCode).toBe(F02_FEATURE_CODE);
    expect(createdJson.meta.latencyMs).toBeGreaterThanOrEqual(0);

    expect(
      verifyChainedAuditChecksum(
        createdJson.data.auditChecksum,
        "GENESIS",
        createdJson.data.tenantId,
        createdJson.data.status,
        createdJson.data.payloadHash,
        TEST_AUDIT_HMAC_KEY,
      ),
    ).toBe(true);

    const replayRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: {
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": "idem-f02-001",
        },
        body: JSON.stringify(body),
      }),
      deps,
    );
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as {
      data: { id: string };
      idempotentReplay: boolean;
    };
    expect(replayJson.idempotentReplay).toBe(true);
    expect(replayJson.data.id).toBe(createdJson.data.id);
    expect(await usageLedger.sumUsage("tenant-alpha", F02_FEATURE_CODE)).toBe(2);

    const conflictRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: {
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": "idem-f02-001",
        },
        body: JSON.stringify(validPayload({ candidateYearsExperience: 2 })),
      }),
      deps,
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: { code: string } };
    expect(conflictBody.error.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("handles 200 PATCH with chained auditChecksum and 409 on stale expectedVersion", async () => {
    const { deps } = makeHarness();

    const createRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify(validPayload()),
      }),
      deps,
    );
    const created = (await createRes.json()) as {
      data: { id: string; version: number; auditChecksum: string };
    };

    const patchRes = await handleF02Patch(
      makeRequest(`https://app.example.com/api/v2/prod/ats-scorer/${created.data.id}`, {
        method: "PATCH",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify({
          expectedVersion: 1,
          candidateSeniority: "mid",
          candidateYearsExperience: 3,
          status: "REVIEWED",
        }),
      }),
      created.data.id,
      deps,
    );
    expect(patchRes.status).toBe(200);
    expect(patchRes.headers.get("cache-control")).toBe("no-store");

    const patched = (await patchRes.json()) as {
      data: {
        version: number;
        status: string;
        tenantId: string;
        payloadHash: string;
        auditChecksum: string;
        overallScore: number;
      };
    };
    expect(patched.data.version).toBe(2);
    expect(patched.data.status).toBe("REVIEWED");
    expect(patched.data.overallScore).toBeLessThan(100);
    expect(
      verifyChainedAuditChecksum(
        patched.data.auditChecksum,
        created.data.auditChecksum,
        patched.data.tenantId,
        patched.data.status,
        patched.data.payloadHash,
        TEST_AUDIT_HMAC_KEY,
      ),
    ).toBe(true);

    const stalePatchRes = await handleF02Patch(
      makeRequest(`https://app.example.com/api/v2/prod/ats-scorer/${created.data.id}`, {
        method: "PATCH",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify({
          expectedVersion: 1,
          candidateYearsExperience: 8,
        }),
      }),
      created.data.id,
      deps,
    );
    expect(stalePatchRes.status).toBe(409);
    const staleBody = (await stalePatchRes.json()) as { error: { code: string } };
    expect(staleBody.error.code).toBe("VERSION_CONFLICT");
  });

  it("handles 200 soft DELETE, blocks 404 resurrection, and never decrements immutable usage ledger", async () => {
    const { deps, usageLedger } = makeHarness();

    const createRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: {
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": "idem-delete-001",
        },
        body: JSON.stringify(validPayload()),
      }),
      deps,
    );
    const created = (await createRes.json()) as { data: { id: string } };
    const usageBeforeDelete = await usageLedger.sumUsage("tenant-alpha", F02_FEATURE_CODE);
    expect(usageBeforeDelete).toBe(2);

    const deleteRes = await handleF02Delete(
      makeRequest(`https://app.example.com/api/v2/prod/ats-scorer/${created.data.id}`, {
        method: "DELETE",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
      }),
      created.data.id,
      deps,
    );
    expect(deleteRes.status).toBe(200);
    const deleteJson = (await deleteRes.json()) as { deleted: boolean; status: string };
    expect(deleteJson.deleted).toBe(true);
    expect(deleteJson.status).toBe("ARCHIVED");

    // Usage ledger is immutable and never refunded
    expect(await usageLedger.sumUsage("tenant-alpha", F02_FEATURE_CODE)).toBe(usageBeforeDelete);

    // Resurrection blocked across GET, PATCH, DELETE, and idempotent POST
    const getAfterDelete = await handleF02Get(
      makeRequest(`https://app.example.com/api/v2/prod/ats-scorer/${created.data.id}`, {
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
      }),
      created.data.id,
      deps,
    );
    expect(getAfterDelete.status).toBe(404);

    const patchAfterDelete = await handleF02Patch(
      makeRequest(`https://app.example.com/api/v2/prod/ats-scorer/${created.data.id}`, {
        method: "PATCH",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify({ expectedVersion: 1, candidateYearsExperience: 7 }),
      }),
      created.data.id,
      deps,
    );
    expect(patchAfterDelete.status).toBe(404);

    const replayAfterDelete = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: {
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": "idem-delete-001",
        },
        body: JSON.stringify(validPayload()),
      }),
      deps,
    );
    expect(replayAfterDelete.status).toBe(404);
  });

  it("enforces 429 per-tenant rate limiting", async () => {
    const tightResilience = new TenantResilienceController(5, 30_000, 15_000, 2, 0);
    const { deps } = makeHarness(tightResilience);

    const r1 = await handleF02List(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
      }),
      deps,
    );
    const r2 = await handleF02List(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
      }),
      deps,
    );
    const r3 = await handleF02List(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
      }),
      deps,
    );

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("cache-control")).toBe("no-store");
    expect(r3.headers.get("retry-after")).toBe("1");
  });

  it("executes < 500ms degraded fallback when resilience.isDegraded(tenantId) is true", async () => {
    const { deps, resilience } = makeHarness();
    resilience.setDegraded("tenant-alpha", true);

    const start = performance.now();
    const res = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify(validPayload({ formattingSignals: undefined })),
      }),
      deps,
    );
    const elapsedMs = performance.now() - start;

    expect(res.status).toBe(201);
    expect(elapsedMs).toBeLessThan(500);

    const json = (await res.json()) as {
      data: { status: string; degradedFallbackUsed: boolean; result: AtsScoreResult };
      meta: { degradedFallbackUsed: boolean; latencyMs: number };
    };
    expect(json.data.status).toBe("DEGRADED");
    expect(json.data.degradedFallbackUsed).toBe(true);
    expect(json.data.result.executionMode).toBe("degraded_fast_path");
    expect(json.meta.degradedFallbackUsed).toBe(true);
    expect(json.meta.latencyMs).toBeLessThan(500);
  });

  it("streams CloudEvents over SSE and returns 404 when resource is missing", async () => {
    const { deps } = makeHarness();

    const createRes = await handleF02Create(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer", {
        method: "POST",
        headers: { "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify(validPayload()),
      }),
      deps,
    );
    const created = (await createRes.json()) as { data: { id: string } };

    const streamRes = await handleF02Stream(
      makeRequest(`https://app.example.com/api/v2/prod/ats-scorer/${created.data.id}/stream`, {
        headers: { "x-api-key": TENANT_A_VIEWER_KEY },
      }),
      created.data.id,
      deps,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(streamRes.headers.get("cache-control")).toBe("no-store");

    const text = await streamRes.text();
    expect(text).toContain(`event: ${F02_CLOUDEVENT_TYPE}`);
    expect(text).toContain('"specversion":"1.0"');
    expect(text).toContain('"stage":"snapshot"');
    expect(text).toContain('"stage":"factor_breakdown"');
    expect(text).toContain('"stage":"complete"');

    const missingStreamRes = await handleF02Stream(
      makeRequest("https://app.example.com/api/v2/prod/ats-scorer/missing-id/stream", {
        headers: { "x-api-key": TENANT_A_VIEWER_KEY },
      }),
      "missing-id",
      deps,
    );
    expect(missingStreamRes.status).toBe(404);
  });

  it("computes inferred formatting deductions and fallback keywords when omitted", () => {
    const res = computeAtsFitScore({
      resumeText: "| Column A | Column B |\n- Built software\n- Fixed bugs",
      jobDescriptionText:
        "Kubernetes distributed systems observability telemetry pipelines and rust microservices.",
      targetKeywords: [],
      requiredSkills: ["rust", "kubernetes"],
      candidateSkills: [],
      candidateYearsExperience: 1,
      targetMinYearsExperience: 5,
      candidateSeniority: "intern",
      targetSeniority: "staff",
    });

    expect(res.overallScore).toBeLessThan(50);
    expect(res.fitBand).toBe("WEAK_FIT");
    expect(res.factors.formattingHygiene.deductions.length).toBeGreaterThan(0);
    expect(res.recommendations.length).toBeGreaterThan(0);
  });

  it("enforces strict Next.js route export hygiene on both short and roadmap slug routes", () => {
    expect(shortCollectionRoute.runtime).toBe("nodejs");
    expect(Object.keys(shortCollectionRoute).sort()).toEqual(["GET", "POST", "runtime"]);

    expect(shortItemRoute.runtime).toBe("nodejs");
    expect(Object.keys(shortItemRoute).sort()).toEqual(["DELETE", "GET", "PATCH", "runtime"]);

    expect(shortStreamRoute.runtime).toBe("nodejs");
    expect(Object.keys(shortStreamRoute).sort()).toEqual(["GET", "runtime"]);

    expect(slugCollectionRoute.runtime).toBe("nodejs");
    expect(Object.keys(slugCollectionRoute).sort()).toEqual(["GET", "POST", "runtime"]);

    expect(slugItemRoute.runtime).toBe("nodejs");
    expect(Object.keys(slugItemRoute).sort()).toEqual(["DELETE", "GET", "PATCH", "runtime"]);

    expect(slugStreamRoute.runtime).toBe("nodejs");
    expect(Object.keys(slugStreamRoute).sort()).toEqual(["GET", "runtime"]);
  });
});
