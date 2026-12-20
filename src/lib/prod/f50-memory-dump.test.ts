import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { PostInterviewMemoryDumpRow } from "@/lib/prod/batch10-repositories";
import {
  F50_DEGRADED_SLA_MS,
  F50_EVENT_TYPE,
  F50_SLA_MAX_MS,
  handleF50Create,
  handleF50Delete,
  handleF50Get,
  handleF50List,
  handleF50Patch,
  handleF50Stream,
  type MemoryDumpResult,
  parseMemoryDump,
} from "@/lib/prod/f50-memory-dump";

const TEST_HMAC = new Uint8Array(32).fill(50);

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
  PostInterviewMemoryDumpRow,
  { readonly extractedQuestions: number; readonly identifiedGaps: number }
> {
  const store = new Map<string, PostInterviewMemoryDumpRow>();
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
      input: CreateStateInput & {
        readonly extractedQuestions: number;
        readonly identifiedGaps: number;
      },
    ) {
      const row: PostInterviewMemoryDumpRow = {
        id: `f50-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        extractedQuestions: input.extractedQuestions,
        identifiedGaps: input.identifiedGaps,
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
      input: UpdateStateInput & {
        readonly extractedQuestions?: number;
        readonly identifiedGaps?: number;
      },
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
      const next: PostInterviewMemoryDumpRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        extractedQuestions: input.extractedQuestions ?? row.extractedQuestions,
        identifiedGaps: input.identifiedGaps ?? row.identifiedGaps,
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
  memoTranscript:
    "They asked me how I would scale the notification queue to 10M users? " +
    "The interviewer asked about a conflict with a staff engineer during Q3 launch. " +
    "I blanked on the exact Kafka partition rebalancing protocol. " +
    "I struggled with SQL index selectivity metrics and should have brought concrete latency numbers.",
  durationSec: 118,
  roundLabel: "System Design Round 2",
  interviewerName: "Maya Lin",
  loopId: "loop-staff-be-2026",
  simulateDegraded: false,
};

describe("R06-F50 Post-Interview 2-Min Memory Dump", () => {
  it("extracts exact questions, self-identified gaps, loop-continuity tags, and meets <10s SLA", () => {
    const res = parseMemoryDump("tenant-a", VALID_PAYLOAD, false);
    expect(res.extractedQuestionsCount).toBe(2);
    expect(res.identifiedGapsCount).toBe(2);
    expect(res.extractedQuestions.map((q) => q.category)).toEqual([
      "system_design",
      "behavioral",
    ]);
    expect(res.identifiedGaps.map((g) => g.severity)).toEqual(["high", "medium"]);
    expect(res.loopContinuityTags).toContain("round:system_design_round_2");
    expect(res.loopContinuityTags).toContain("loop:loop_staff_be_2026");
    expect(res.loopContinuityTags).toContain("has_gaps");
    expect(res.loopContinuityTags).toContain("topic:system_design");
    expect(res.slaTargetMs).toBe(F50_SLA_MAX_MS);
    expect(res.slaMet).toBe(true);
    expect(res.conversionLatencyMs).toBeLessThan(F50_SLA_MAX_MS);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400 (including durationSec > 180)", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF50List(
      new Request("https://app.test/api/v2/prod/memory-dump"),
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

    const forbidden = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, durationSec: 240 }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f50" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      extractedQuestions: number;
      identifiedGaps: number;
      version: number;
      event: { specversion: string; type: string };
      result: MemoryDumpResult;
    };
    expect(createdJson.extractedQuestions).toBe(2);
    expect(createdJson.identifiedGaps).toBe(2);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F50_EVENT_TYPE);
    expect(createdJson.result.slaMet).toBe(true);

    const replay = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f50" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f50" },
        body: JSON.stringify({ ...VALID_PAYLOAD, interviewerName: "Other Interviewer" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF50Patch(
      new Request(`https://app.test/api/v2/prod/memory-dump/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "HANDED_OFF" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF50Patch(
      new Request(`https://app.test/api/v2/prod/memory-dump/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "HANDED_OFF" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("HANDED_OFF");

    const stream = await handleF50Stream(
      new Request(`https://app.test/api/v2/prod/memory-dump/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF50Get(
      new Request(`https://app.test/api/v2/prod/memory-dump/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF50Delete(
      new Request(`https://app.test/api/v2/prod/memory-dump/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f50" },
        body: JSON.stringify({ ...VALID_PAYLOAD, roundLabel: "Different Round" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded <500ms fallback capture", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      result: MemoryDumpResult;
    };
    expect(json.status).toBe("DEGRADED_RAW_CAPTURE");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.slaTargetMs).toBe(F50_DEGRADED_SLA_MS);
    expect(json.result.conversionLatencyMs).toBeLessThan(F50_DEGRADED_SLA_MS);
    expect(json.result.loopContinuityTags).toContain("mode:degraded_raw");

    const limited = await handleF50Create(
      new Request("https://app.test/api/v2/prod/memory-dump", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
