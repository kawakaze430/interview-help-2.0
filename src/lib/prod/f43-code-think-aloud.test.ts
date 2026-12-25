import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CodeThinkAloudSessionRow } from "@/lib/prod/batch09-repositories";
import {
  evaluateCodeThinkAloud,
  F43_EVENT_TYPE,
  handleF43Create,
  handleF43Delete,
  handleF43Get,
  handleF43List,
  handleF43Patch,
  handleF43Stream,
} from "@/lib/prod/f43-code-think-aloud";

const TEST_HMAC = new Uint8Array(32).fill(43);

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
  CodeThinkAloudSessionRow,
  { readonly language: string; readonly alignmentScorePct: number }
> {
  const store = new Map<string, CodeThinkAloudSessionRow>();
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
      input: CreateStateInput & { readonly language: string; readonly alignmentScorePct: number },
    ) {
      const row: CodeThinkAloudSessionRow = {
        id: `f43-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        language: input.language,
        alignmentScorePct: input.alignmentScorePct,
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
      input: UpdateStateInput & { readonly language?: string; readonly alignmentScorePct?: number },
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
      const next: CodeThinkAloudSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        language: input.language ?? row.language,
        alignmentScorePct: input.alignmentScorePct ?? row.alignmentScorePct,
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
  language: "typescript",
  alignmentWindowSec: 15,
  simulateDegraded: false,
  codeCheckpoints: [
    {
      timestampSec: 10,
      symbolName: "twoSum",
      hasLoopOrRecursion: true,
      handlesEdgeCase: true,
    },
    {
      timestampSec: 40,
      symbolName: "detectCycle",
      hasLoopOrRecursion: true,
      handlesEdgeCase: true,
    },
  ],
  transcriptSegments: [
    {
      timestampSec: 12,
      utterance:
        "Using a hash map in twoSum gives O(n) time and handles empty input and duplicate keys.",
    },
    {
      timestampSec: 44,
      utterance:
        "Floyd tortoise and hare in detectCycle runs in O(n) time, O(1) space, handling null head and cycle detection.",
    },
  ],
};

describe("R06-F43 Code Think-Aloud Clarity Coach", () => {
  it("aligns checkpoints with transcript, detects Big-O and edge-cases, and meets >= 90% SLA", () => {
    const res = evaluateCodeThinkAloud(VALID_PAYLOAD, false);
    expect(res.alignmentScorePct).toBe(100);
    expect(res.meetsAlignmentTarget).toBe(true);
    expect(res.latencySlaMet).toBe(true);
    expect(res.complexityMentions).toEqual(["O(1)", "O(n)"]);
    expect(res.edgeCaseMentions).toEqual(["cycle", "duplicate", "empty", "null"]);
    expect(res.coachingHints.length).toBeGreaterThanOrEqual(1);

    const lowClarity = evaluateCodeThinkAloud(
      {
        ...VALID_PAYLOAD,
        transcriptSegments: [
          { timestampSec: 12, utterance: "I am just looping through the array here." },
        ],
      },
      false,
    );
    expect(lowClarity.alignmentScorePct).toBe(0);
    expect(lowClarity.meetsAlignmentTarget).toBe(false);
    expect(lowClarity.coachingHints.some((h) => h.includes("O(n)"))).toBe(true);
    expect(lowClarity.coachingHints.some((h) => h.includes("edge case"))).toBe(true);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF43List(
      new Request("https://app.test/api/v2/prod/code-think-aloud"),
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

    const forbidden = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ language: "", codeCheckpoints: [], transcriptSegments: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f43" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      alignmentScorePct: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.alignmentScorePct).toBe(100);
    expect(createdJson.auditChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F43_EVENT_TYPE);

    const replay = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f43" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f43" },
        body: JSON.stringify({ ...VALID_PAYLOAD, language: "python" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const okPatch = await handleF43Patch(
      new Request(`https://app.test/api/v2/prod/code-think-aloud/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);
    const patchedJson = (await okPatch.json()) as { version: number; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const badVer = await handleF43Patch(
      new Request(`https://app.test/api/v2/prod/code-think-aloud/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COACHING_READY" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF43Stream(
      new Request(`https://app.test/api/v2/prod/code-think-aloud/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await stream.text();
    expect(sseText).toContain(F43_EVENT_TYPE);

    const idor = await handleF43Get(
      new Request(`https://app.test/api/v2/prod/code-think-aloud/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF43Delete(
      new Request(`https://app.test/api/v2/prod/code-think-aloud/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f43" },
        body: JSON.stringify({ ...VALID_PAYLOAD, language: "go" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f43-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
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

    const limited = await handleF43Create(
      new Request("https://app.test/api/v2/prod/code-think-aloud", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f43-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
