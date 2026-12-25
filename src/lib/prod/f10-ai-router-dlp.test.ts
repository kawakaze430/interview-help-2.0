import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import * as shortCollectionRoute from "@/app/api/v2/prod/ai-router-dlp/route";
import * as shortItemRoute from "@/app/api/v2/prod/ai-router-dlp/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/ai-router-dlp/[id]/stream/route";
import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/r38-unified-ai-router-dlp-guardrails/route";
import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/r38-unified-ai-router-dlp-guardrails/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/r38-unified-ai-router-dlp-guardrails/[id]/stream/route";
import { hashApiKey, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import {
  TenantResilienceController,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { AiRoutingTraceRow } from "@/lib/prod/batch02-repositories";
import {
  computeParetoFrontier,
  F10_CONTRACT_ID,
  F10_EVENT_TYPE,
  F10_FEATURE_CODE,
  handleF10Create,
  handleF10Delete,
  handleF10Get,
  handleF10List,
  handleF10Patch,
  handleF10Stream,
  isValidLuhn,
  type AiRouterDlpResult,
  type AiRoutingTraceRepo,
  type CandidateModel,
  type F10HandlerDeps,
} from "@/lib/prod/f10-ai-router-dlp";

const TEST_HMAC_KEY = new Uint8Array(32).fill(10);
const TENANT_A_MEMBER_KEY = "ih2_f10_tenant_a_member_key";
const TENANT_A_VIEWER_KEY = "ih2_f10_tenant_a_viewer_key";
const TENANT_B_MEMBER_KEY = "ih2_f10_tenant_b_member_key";

function createTestHarness(rateLimitCapacity = 10) {
  const rows: AiRoutingTraceRow[] = [];
  const usageRows: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];
  let seq = 1;

  const repo: AiRoutingTraceRepo = {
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
      return rows.filter((r) => r.tenantId === tenantId && r.deletedAt === null).slice(0, limit);
    },
    async create(
      input: CreateStateInput & {
        readonly selectedModel: string;
        readonly dlpRedactionsCount: number;
      },
    ) {
      const now = new Date();
      const row: AiRoutingTraceRow = {
        id: `f10_${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        selectedModel: input.selectedModel,
        dlpRedactionsCount: input.dlpRedactionsCount,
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
    async updateWithVersion(
      input: UpdateStateInput & {
        readonly selectedModel?: string;
        readonly dlpRedactionsCount?: number;
      },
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
      const next: AiRoutingTraceRow = {
        ...prev,
        status: input.status,
        payloadHash: input.payloadHash,
        selectedModel: input.selectedModel ?? prev.selectedModel,
        dlpRedactionsCount: input.dlpRedactionsCount ?? prev.dlpRedactionsCount,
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
      if (hash === hashApiKey(TENANT_A_MEMBER_KEY)) {
        return {
          id: "key-a-member",
          tenantId: "tenant-a",
          actorId: "actor-a",
          roles: ["member"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(TENANT_A_VIEWER_KEY)) {
        return {
          id: "key-a-viewer",
          tenantId: "tenant-a",
          actorId: "actor-a-viewer",
          roles: ["viewer"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(TENANT_B_MEMBER_KEY)) {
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
  const deps: F10HandlerDeps = {
    repo,
    usageLedger,
    authDeps,
    resilience,
    hmacKey: TEST_HMAC_KEY,
  };
  return { deps, resilience, usageLedger };
}

const VALID_PAYLOAD = {
  contractVersion: F10_CONTRACT_ID,
  prompt: "Summarize candidate distributed systems interview rubric with latency SLO targets.",
  estimatedTokens: 2000,
  constraints: {
    maxCostPer1kTokensUsd: 0.01,
    maxP99LatencyMs: 1200,
    minQualityScore: 80,
    requiredRegion: "eu-west",
    requireZeroDataRetention: true,
    optimizationObjective: "balanced" as const,
  },
};

describe("R06-F10 R38 Unified AI Router & DLP Guardrails via OWN-04 (100% production suite)", () => {
  it("exports ONLY valid Next.js route symbols on both dedicated and roadmap slug routes", () => {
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
    const spoofed = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "tenant-a",
        "x-actor-roles": "owner",
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF10Create(spoofed, deps)).status).toBe(401);

    const viewerWrite = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_VIEWER_KEY,
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF10Create(viewerWrite, deps)).status).toBe(403);
  });

  it("rejects malformed JSON and Zod schema violations with 400", async () => {
    const { deps } = createTestHarness();
    const badJson = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: "{invalid-json",
    });
    expect((await handleF10Create(badJson, deps)).status).toBe(400);

    const badSchema = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: JSON.stringify({
        contractVersion: "contracts.ai.router.invalid.v0",
        prompt: "",
        estimatedTokens: -5,
      }),
    });
    const r400 = await handleF10Create(badSchema, deps);
    expect(r400.status).toBe(400);
    const body = (await r400.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("redacts email, US SSN, AWS/API/Bearer tokens, Luhn credit card PAN, and private key header with zero raw secret leakage", async () => {
    const { deps } = createTestHarness();

    const rawEmail = "candidate.secret@example.org";
    const rawSsn = "123-45-6789";
    const rawAwsKey = "AKIAIOSFODNN7EXAMPLE";
    const rawApiKey = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWx";
    const rawBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig";
    const rawValidCard = "4242-4242-4242-4242";
    const rawNonLuhnDigits = "4242-4242-4242-4243";
    const rawPrivKeyHeader = "-----BEGIN RSA PRIVATE KEY-----";

    expect(isValidLuhn(rawValidCard.replace(/-/g, ""))).toBe(true);
    expect(isValidLuhn(rawNonLuhnDigits.replace(/-/g, ""))).toBe(false);

    const secretPrompt = [
      `Contact ${rawEmail} with SSN ${rawSsn}.`,
      `AWS ${rawAwsKey}, key ${rawApiKey}, auth ${rawBearer}.`,
      `Card ${rawValidCard} and ref ${rawNonLuhnDigits}.`,
      rawPrivKeyHeader,
    ].join(" ");

    const req = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_MEMBER_KEY,
        "idempotency-key": "idem-dlp-secrets",
      },
      body: JSON.stringify({
        ...VALID_PAYLOAD,
        prompt: secretPrompt,
      }),
    });

    const res = await handleF10Create(req, deps);
    expect(res.status).toBe(201);
    const rawResponseText = await res.text();

    // ZERO raw secret leakage anywhere in response (record.resultJson, record.payloadJson, event)
    for (const secret of [
      rawEmail,
      rawSsn,
      rawAwsKey,
      rawApiKey,
      rawBearer,
      rawValidCard,
      rawPrivKeyHeader,
    ]) {
      expect(rawResponseText).not.toContain(secret);
    }

    // Non-Luhn 16-digit reference is preserved without false positive redaction
    expect(rawResponseText).toContain(rawNonLuhnDigits);

    const parsed = JSON.parse(rawResponseText) as {
      record: AiRoutingTraceRow & { resultJson: AiRouterDlpResult };
    };
    expect(parsed.record.dlpRedactionsCount).toBe(7);
    expect(parsed.record.resultJson.dlpRedactionsCount).toBe(7);
    expect(parsed.record.resultJson.dlpFindings).toHaveLength(7);

    const categories = new Set(parsed.record.resultJson.dlpFindings.map((f) => f.category));
    expect(categories.has("EMAIL_ADDRESS")).toBe(true);
    expect(categories.has("US_SSN")).toBe(true);
    expect(categories.has("AWS_ACCESS_KEY")).toBe(true);
    expect(categories.has("API_TOKEN")).toBe(true);
    expect(categories.has("BEARER_TOKEN")).toBe(true);
    expect(categories.has("CREDIT_CARD_PAN")).toBe(true);
    expect(categories.has("PRIVATE_KEY_HEADER")).toBe(true);

    for (const finding of parsed.record.resultJson.dlpFindings) {
      expect(finding.sha256Fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(finding.replacementToken).toContain(`[REDACTED:${finding.category}:`);
    }
  });

  it("computes Pareto frontier, enforces residency and zero-retention constraints, and routes in < 10ms", async () => {
    const { deps } = createTestHarness();

    const customModels: CandidateModel[] = [
      {
        modelId: "fast-cheap-eu",
        provider: "google",
        costPer1kTokensUsd: 0.0006,
        p99LatencyMs: 320,
        qualityScore: 84,
        regions: ["eu-west"],
        zeroDataRetention: true,
        supportsStreaming: true,
      },
      {
        modelId: "dominated-eu",
        provider: "openai",
        costPer1kTokensUsd: 0.002,
        p99LatencyMs: 600,
        qualityScore: 80, // Strictly dominated by fast-cheap-eu on all 3 axes
        regions: ["eu-west"],
        zeroDataRetention: true,
        supportsStreaming: true,
      },
      {
        modelId: "high-quality-eu",
        provider: "anthropic",
        costPer1kTokensUsd: 0.008,
        p99LatencyMs: 900,
        qualityScore: 95,
        regions: ["eu-west"],
        zeroDataRetention: true,
        supportsStreaming: true,
      },
      {
        modelId: "us-only-super",
        provider: "openai",
        costPer1kTokensUsd: 0.0001,
        p99LatencyMs: 100,
        qualityScore: 99,
        regions: ["us-east"], // Violates eu-west residency
        zeroDataRetention: true,
        supportsStreaming: true,
      },
      {
        modelId: "non-zdr-eu",
        provider: "openai",
        costPer1kTokensUsd: 0.0001,
        p99LatencyMs: 120,
        qualityScore: 98,
        regions: ["eu-west"],
        zeroDataRetention: false, // Violates requireZeroDataRetention
        supportsStreaming: true,
      },
    ];

    // Direct unit check on Pareto frontier excluding dominated model
    const euEligible = customModels.filter(
      (m) => m.regions.includes("eu-west") && m.zeroDataRetention,
    );
    const frontierIds = computeParetoFrontier(euEligible).map((m) => m.modelId);
    expect(frontierIds).toContain("fast-cheap-eu");
    expect(frontierIds).toContain("high-quality-eu");
    expect(frontierIds).not.toContain("dominated-eu");

    const req = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_MEMBER_KEY,
        "idempotency-key": "idem-pareto-1",
      },
      body: JSON.stringify({
        contractVersion: F10_CONTRACT_ID,
        prompt: "Evaluate system design trade-offs.",
        estimatedTokens: 1500,
        candidateModels: customModels,
        constraints: {
          maxCostPer1kTokensUsd: 0.01,
          maxP99LatencyMs: 1200,
          minQualityScore: 75,
          requiredRegion: "eu-west",
          requireZeroDataRetention: true,
          optimizationObjective: "highest_quality",
        },
      }),
    });

    const res = await handleF10Create(req, deps);
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      record: AiRoutingTraceRow & { resultJson: AiRouterDlpResult };
    };
    expect(body.record.selectedModel).toBe("high-quality-eu");
    expect(body.record.resultJson.paretoFrontier).toEqual(["high-quality-eu", "fast-cheap-eu"]);
    expect(body.record.resultJson.fallbackChain).toEqual(["fast-cheap-eu", "dominated-eu"]);
    expect(body.record.resultJson.rejectedModelsCount).toBe(2);
    expect(body.record.resultJson.routerOverheadMs).toBeLessThan(10);

    // Impossible constraints -> 422 NO_ELIGIBLE_MODELS
    const impossibleReq = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_MEMBER_KEY,
        "idempotency-key": "idem-pareto-impossible",
      },
      body: JSON.stringify({
        ...VALID_PAYLOAD,
        constraints: {
          ...VALID_PAYLOAD.constraints,
          requiredRegion: "ap-northeast-9",
        },
      }),
    });
    const r422 = await handleF10Create(impossibleReq, deps);
    expect(r422.status).toBe(422);
  });

  it("supports idempotent create (201/200/409), optimistic PATCH (200/409), CloudEvents 1.0 SSE stream, cross-tenant IDOR 404, soft-delete blocking resurrection (404), and immutable usage ledger", async () => {
    const { deps, usageLedger } = createTestHarness(10);

    const makeCreateReq = () =>
      new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": "idem-f10-lifecycle",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      });

    // 1. Create -> 201 + CloudEvent 1.0
    const rCreate = await handleF10Create(makeCreateReq(), deps);
    expect(rCreate.status).toBe(201);
    const createBody = (await rCreate.json()) as {
      feature: string;
      record: AiRoutingTraceRow;
      event: { specversion: string; type: string; datacontenttype: string; subject: string };
    };
    expect(createBody.feature).toBe(F10_FEATURE_CODE);
    expect(createBody.record.version).toBe(1);
    expect(createBody.event.specversion).toBe("1.0");
    expect(createBody.event.type).toBe(F10_EVENT_TYPE);
    expect(createBody.event.datacontenttype).toBe("application/json");
    expect(createBody.event.subject).toBe(createBody.record.id);

    const id = createBody.record.id;

    // 2. Identical payload with same key -> 200 replay
    const rReplay = await handleF10Create(makeCreateReq(), deps);
    expect(rReplay.status).toBe(200);
    expect(rReplay.headers.get("x-idempotency-replayed")).toBe("true");

    // 3. Different payload with same key -> 409 conflict
    const conflictReq = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_MEMBER_KEY,
        "idempotency-key": "idem-f10-lifecycle",
      },
      body: JSON.stringify({ ...VALID_PAYLOAD, estimatedTokens: 4000 }),
    });
    expect((await handleF10Create(conflictReq, deps)).status).toBe(409);

    // 4. Cross-tenant IDOR isolation -> 404 for tenant-b
    const idorGet = new NextRequest(`https://app.example.com/api/v2/prod/ai-router-dlp/${id}`, {
      headers: { "x-api-key": TENANT_B_MEMBER_KEY },
    });
    expect((await handleF10Get(idorGet, id, deps)).status).toBe(404);

    const idorPatch = new NextRequest(`https://app.example.com/api/v2/prod/ai-router-dlp/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_B_MEMBER_KEY },
      body: JSON.stringify({ expectedVersion: 1, estimatedTokens: 3000 }),
    });
    expect((await handleF10Patch(idorPatch, id, deps)).status).toBe(404);

    const idorDelete = new NextRequest(`https://app.example.com/api/v2/prod/ai-router-dlp/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": TENANT_B_MEMBER_KEY },
    });
    expect((await handleF10Delete(idorDelete, id, deps)).status).toBe(404);

    // 5. Optimistic lock PATCH: stale expectedVersion -> 409, valid -> 200 & chained checksum
    const stalePatch = new NextRequest(`https://app.example.com/api/v2/prod/ai-router-dlp/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: JSON.stringify({ expectedVersion: 99, estimatedTokens: 3000 }),
    });
    expect((await handleF10Patch(stalePatch, id, deps)).status).toBe(409);

    const okPatch = new NextRequest(`https://app.example.com/api/v2/prod/ai-router-dlp/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: JSON.stringify({
        expectedVersion: 1,
        constraints: {
          ...VALID_PAYLOAD.constraints,
          optimizationObjective: "lowest_cost",
        },
      }),
    });
    const rPatch = await handleF10Patch(okPatch, id, deps);
    expect(rPatch.status).toBe(200);
    const patchBody = (await rPatch.json()) as { record: AiRoutingTraceRow };
    expect(patchBody.record.version).toBe(2);
    expect(
      verifyChainedAuditChecksum(
        patchBody.record.auditChecksum,
        createBody.record.auditChecksum,
        "tenant-a",
        patchBody.record.status,
        patchBody.record.payloadHash,
        TEST_HMAC_KEY,
      ),
    ).toBe(true);

    // 6. SSE stream emits CloudEvents 1.0
    const streamReq = new NextRequest(
      `https://app.example.com/api/v2/prod/ai-router-dlp/${id}/stream`,
      { headers: { "x-api-key": TENANT_A_MEMBER_KEY } },
    );
    const rStream = await handleF10Stream(streamReq, id, deps);
    expect(rStream.status).toBe(200);
    expect(rStream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await rStream.text();
    expect(sseText).toContain(F10_EVENT_TYPE);
    expect(sseText).toContain("DLP_GUARDRAILS_VERIFIED");

    // 7. Soft-DELETE -> 200, usage ledger NEVER refunded, resurrection blocked with 404
    expect(await usageLedger.sumUsage("tenant-a", F10_FEATURE_CODE)).toBe(2);
    const delReq = new NextRequest(`https://app.example.com/api/v2/prod/ai-router-dlp/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": TENANT_A_MEMBER_KEY },
    });
    const rDel = await handleF10Delete(delReq, id, deps);
    expect(rDel.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F10_FEATURE_CODE)).toBe(2);

    const getAfterDel = new NextRequest(`https://app.example.com/api/v2/prod/ai-router-dlp/${id}`, {
      headers: { "x-api-key": TENANT_A_MEMBER_KEY },
    });
    expect((await handleF10Get(getAfterDel, id, deps)).status).toBe(404);

    // Replaying same idempotency key after soft-delete MUST return 404 (not 200 and not 409)
    expect((await handleF10Create(makeCreateReq(), deps)).status).toBe(404);
    const deletedDiffPayloadReq = new NextRequest(
      "https://app.example.com/api/v2/prod/ai-router-dlp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": "idem-f10-lifecycle",
        },
        body: JSON.stringify({ ...VALID_PAYLOAD, estimatedTokens: 9999 }),
      },
    );
    expect((await handleF10Create(deletedDiffPayloadReq, deps)).status).toBe(404);
  });

  it("enforces per-tenant degraded fallback (<500ms) and 429 rate limiting", async () => {
    const { deps, resilience } = createTestHarness(3);
    resilience.setDegraded("tenant-a", true);

    const makeReq = (key: string) =>
      new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": key,
        },
        body: JSON.stringify(VALID_PAYLOAD),
      });

    const start = performance.now();
    const r1 = await handleF10Create(makeReq("deg-1"), deps);
    const elapsedMs = performance.now() - start;
    expect(r1.status).toBe(201);
    expect(elapsedMs).toBeLessThan(500);
    const b1 = (await r1.json()) as {
      record: AiRoutingTraceRow & { resultJson: AiRouterDlpResult };
    };
    expect(b1.record.degradedFallbackUsed).toBe(true);
    expect(b1.record.status).toBe("DEGRADED_ROUTED");
    expect(b1.record.resultJson.routerOverheadMs).toBeLessThan(10);

    // Exhaust 3-token bucket -> 4th returns 429
    expect((await handleF10Create(makeReq("deg-2"), deps)).status).toBe(201);
    expect((await handleF10Create(makeReq("deg-3"), deps)).status).toBe(201);
    expect((await handleF10Create(makeReq("deg-4"), deps)).status).toBe(429);

    const listReq = new NextRequest("https://app.example.com/api/v2/prod/ai-router-dlp", {
      headers: { "x-api-key": TENANT_A_MEMBER_KEY },
    });
    const listRes = await handleF10List(listReq, deps);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      feature: string;
      degraded: boolean;
      items: AiRoutingTraceRow[];
    };
    expect(listBody.feature).toBe(F10_FEATURE_CODE);
    expect(listBody.degraded).toBe(true);
    expect(listBody.items).toHaveLength(3);
  });
});
