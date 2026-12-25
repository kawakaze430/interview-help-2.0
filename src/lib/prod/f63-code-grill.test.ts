import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CodeGrillSessionRow } from "@/lib/prod/batch13-repositories";
import {
  buildCodeGrillSession,
  F63_EVENT_TYPE,
  F63_QUESTION_COUNT,
  handleF63Create,
  handleF63Delete,
  handleF63Get,
  handleF63List,
  handleF63Patch,
  handleF63Stream,
} from "@/lib/prod/f63-code-grill";

const TEST_HMAC = new Uint8Array(32).fill(63);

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
  CodeGrillSessionRow,
  { readonly repoName: string; readonly questionCount: number }
> {
  const store = new Map<string, CodeGrillSessionRow>();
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
      input: CreateStateInput & { readonly repoName: string; readonly questionCount: number },
    ) {
      const row: CodeGrillSessionRow = {
        id: `f63-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        repoName: input.repoName,
        questionCount: input.questionCount,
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
      input: UpdateStateInput & { readonly repoName?: string; readonly questionCount?: number },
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
      const next: CodeGrillSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        repoName: input.repoName ?? row.repoName,
        questionCount: input.questionCount ?? row.questionCount,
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
  repoName: "acme/payments-ledger",
  primaryLanguage: "TypeScript",
  modules: [
    {
      filePath: "src/ledger/idempotency.ts",
      symbols: ["acquireIdempotencyLock", "replayStoredReceipt"],
      lineCount: 184,
      complexity: 14,
    },
    {
      filePath: "src/settlement/batcher.ts",
      symbols: ["flushSettlementBatch", "reconcileTotals"],
      lineCount: 242,
      complexity: 19,
    },
    {
      filePath: "src/api/webhook.ts",
      symbols: ["verifyWebhookSignature"],
      lineCount: 96,
      complexity: 9,
    },
  ],
  simulateDegraded: false,
};

describe("R06-F63 Grill Me on My Code GitHub Mode", () => {
  it("generates exactly 15 deterministic repo-grounded why questions with AST SHA-256 digest", () => {
    const first = buildCodeGrillSession(VALID_PAYLOAD, false);
    const second = buildCodeGrillSession(VALID_PAYLOAD, false);

    expect(first.questionCount).toBe(F63_QUESTION_COUNT);
    expect(first.questions).toHaveLength(15);
    expect(first.repoAstDigestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.repoAstDigestSha256).toBe(second.repoAstDigestSha256);

    const filePaths = new Set(VALID_PAYLOAD.modules.map((m) => m.filePath));
    const symbols = new Set(VALID_PAYLOAD.modules.flatMap((m) => m.symbols));
    for (const q of first.questions) {
      expect(filePaths.has(q.filePath)).toBe(true);
      expect(symbols.has(q.symbol)).toBe(true);
      expect(q.question.toLowerCase()).toContain("why");
      expect(q.question).toContain(q.filePath);
      expect(q.question).toContain(q.symbol);
    }
  });

  it("enforces fail-closed auth 401/403 and Zod 400 validation errors", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF63List(new Request("https://app.test/api/v2/prod/code-grill"), {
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

    const forbidden = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, modules: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f63" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      questionCount: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.questionCount).toBe(15);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F63_EVENT_TYPE);

    const replay = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f63" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f63" },
        body: JSON.stringify({ ...VALID_PAYLOAD, repoName: "acme/different-repo" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF63Patch(
      new Request(`https://app.test/api/v2/prod/code-grill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF63Patch(
      new Request(`https://app.test/api/v2/prod/code-grill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF63Stream(
      new Request(`https://app.test/api/v2/prod/code-grill/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await stream.text();
    expect(sseBody).toContain(F63_EVENT_TYPE);

    const idor = await handleF63Get(
      new Request(`https://app.test/api/v2/prod/code-grill/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF63Delete(
      new Request(`https://app.test/api/v2/prod/code-grill/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f63" },
        body: JSON.stringify({ ...VALID_PAYLOAD, repoName: "acme/resurrect-attempt" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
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
      questionCount: number;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.questionCount).toBe(15);

    const limited = await handleF63Create(
      new Request("https://app.test/api/v2/prod/code-grill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
