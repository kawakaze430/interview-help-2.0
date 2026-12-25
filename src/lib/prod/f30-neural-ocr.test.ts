import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { OcrExtractionJobRow } from "@/lib/prod/batch06-repositories";
import {
  evaluateNeuralOcrJob,
  F30_CONTRACT_ID,
  F30_EVENT_TYPE,
  handleF30Create,
  handleF30Delete,
  handleF30Get,
  handleF30List,
  handleF30Patch,
  handleF30Stream,
  serializeTableToMarkdown,
} from "@/lib/prod/f30-neural-ocr";

const TEST_HMAC = new Uint8Array(32).fill(30);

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
  OcrExtractionJobRow,
  { readonly ocrEngine: string; readonly pageCount: number }
> {
  const store = new Map<string, OcrExtractionJobRow>();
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
        readonly ocrEngine: string;
        readonly pageCount: number;
      },
    ) {
      const row: OcrExtractionJobRow = {
        id: `f30-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        ocrEngine: input.ocrEngine,
        pageCount: input.pageCount,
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
        readonly ocrEngine?: string;
        readonly pageCount?: number;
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
      const next: OcrExtractionJobRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        ocrEngine: input.ocrEngine ?? row.ocrEngine,
        pageCount: input.pageCount ?? row.pageCount,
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
  documentId: "doc-resume-001",
  filename: "candidate_cv.pdf",
  mimeType: "application/pdf" as const,
  pageCount: 2,
  scanConfidence: 0.97,
  hasTables: false,
  isMultiColumn: false,
  isHandwritten: false,
  estimatedCpuMsPerPage: 115,
  words: [
    { text: "Senior", page: 1, x0: 0.1, y0: 0.2, x1: 0.25, y1: 0.24, confidence: 0.99 },
    { text: "Engineer", page: 1, x0: 0.26, y0: 0.2, x1: 1.2, y1: 0.24, confidence: 0.96 },
  ],
  tables: [
    {
      page: 1,
      headers: ["Skill", "Years"],
      rows: [["TypeScript|Node", "6"]],
    },
  ],
  preferredEngine: "auto" as const,
  simulateDegraded: false,
};

describe("R06-F30 R34 Neural OCR & R43 Attachment Ingestion", () => {
  it("routes engines by confidence/layout, normalizes [0..1] boxes, serializes Markdown tables, and checks < 180ms/page SLA", () => {
    const clean = evaluateNeuralOcrJob(VALID_PAYLOAD, false);
    expect(clean.contractId).toBe(F30_CONTRACT_ID);
    expect(clean.ocrEngine).toBe("tesseract");
    expect(clean.cpuFastPathMet).toBe(true);
    expect(clean.contentDigest).toHaveLength(64);
    expect(clean.normalizedWords[1]?.x1).toBe(1);
    expect(clean.markdownTables[0]?.markdown).toContain("| Skill | Years |");
    expect(clean.markdownTables[0]?.markdown).toContain("TypeScript\\|Node");

    const surya = evaluateNeuralOcrJob({ ...VALID_PAYLOAD, hasTables: true }, false);
    expect(surya.ocrEngine).toBe("surya");

    const paddle = evaluateNeuralOcrJob(
      { ...VALID_PAYLOAD, hasTables: true, isMultiColumn: true },
      false,
    );
    expect(paddle.ocrEngine).toBe("paddle");

    const minicpm = evaluateNeuralOcrJob(
      { ...VALID_PAYLOAD, scanConfidence: 0.55 },
      false,
    );
    expect(minicpm.ocrEngine).toBe("minicpm-v");

    const handwritten = evaluateNeuralOcrJob(
      { ...VALID_PAYLOAD, isHandwritten: true },
      false,
    );
    expect(handwritten.ocrEngine).toBe("minicpm-v");

    const tbl = serializeTableToMarkdown({
      page: 2,
      headers: ["Role", "Term"],
      rows: [["Staff", "2024-2026"]],
    });
    expect(tbl.rowCount).toBe(1);
    expect(tbl.columnCount).toBe(2);
    expect(tbl.markdown).toContain("| --- | --- |");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF30List(new Request("https://app.test/api/v2/prod/neural-ocr"), {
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

    const forbidden = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ documentId: "" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency replay 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f30" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F30_EVENT_TYPE);

    const replay = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f30" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f30" },
        body: JSON.stringify({ ...VALID_PAYLOAD, filename: "other.pdf" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const okPatch = await handleF30Patch(
      new Request(`https://app.test/api/v2/prod/neural-ocr/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);

    const badVer = await handleF30Patch(
      new Request(`https://app.test/api/v2/prod/neural-ocr/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF30Stream(
      new Request(`https://app.test/api/v2/prod/neural-ocr/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF30Get(
      new Request(`https://app.test/api/v2/prod/neural-ocr/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF30Delete(
      new Request(`https://app.test/api/v2/prod/neural-ocr/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f30" },
        body: JSON.stringify({ ...VALID_PAYLOAD, filename: "mutated.pdf" }),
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

    const first = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true, isHandwritten: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      ocrEngine: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_COMPLETED");
    expect(json.ocrEngine).toBe("tesseract");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF30Create(
      new Request("https://app.test/api/v2/prod/neural-ocr", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
