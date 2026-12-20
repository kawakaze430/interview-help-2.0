import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { DocumentExportJobRow } from "@/lib/prod/batch05-repositories";
import {
  escapeHtml,
  evaluatePdfExportJob,
  F24_EVENT_TYPE,
  handleF24Create,
  handleF24Delete,
  handleF24Get,
  handleF24List,
  handleF24Patch,
  handleF24Stream,
} from "@/lib/prod/f24-pdf-export";

const TEST_HMAC = new Uint8Array(32).fill(24);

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
  DocumentExportJobRow,
  { readonly templateKey: string; readonly pageCount: number }
> {
  const store = new Map<string, DocumentExportJobRow>();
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
      input: CreateStateInput & { readonly templateKey: string; readonly pageCount: number },
    ) {
      const row: DocumentExportJobRow = {
        id: `f24-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        templateKey: input.templateKey,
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
      input: UpdateStateInput & { readonly templateKey?: string; readonly pageCount?: number },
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
      const next: DocumentExportJobRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        templateKey: input.templateKey ?? row.templateKey,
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
  templateKey: "executive-candidate-dossier-v1",
  title: "Q4 Candidate Report <script>alert(1)</script>",
  pageSize: "A4" as const,
  pdfProfile: "PDF/A-2b" as const,
  marginsMm: { top: 20, right: 16, bottom: 20, left: 16 },
  branding: {
    organizationName: "VitaTalent & Co.",
    primaryColorHex: "#0F172A",
    headerText: "Confidential <Report>",
    footerText: "Page Footer",
    watermarkText: "INTERNAL",
  },
  blocks: [
    { id: "b1", type: "heading" as const, level: 1, content: "Executive Summary" },
    { id: "b2", type: "paragraph" as const, content: "Safe content with <img src=x onerror=alert(1)>" },
    { id: "b3", type: "page_break" as const, content: "" },
    {
      id: "b4",
      type: "table" as const,
      content: "Scores",
      rows: [
        ["Metric", "Value"],
        ["Latency", "120ms"],
      ],
    },
  ],
};

describe("R06-F24 Deterministic PDF & Branded Report Export", () => {
  it("escapes XSS payloads, plans pages deterministically, and stays under < 900ms SLA", () => {
    const a = evaluatePdfExportJob({ ...VALID_PAYLOAD, simulateDegraded: false }, false);
    const b = evaluatePdfExportJob({ ...VALID_PAYLOAD, simulateDegraded: false }, false);

    expect(a.pdfDigest).toBe(b.pdfDigest);
    expect(a.pageCount).toBe(2);
    expect(a.layout.pageBreaksAfterBlockIds).toEqual(["b3"]);
    expect(a.htmlDocument).not.toContain("<script>");
    expect(a.htmlDocument).not.toContain("<img src=x");
    expect(a.htmlDocument).toContain(escapeHtml("<script>alert(1)</script>"));
    expect(a.slaThresholdMs).toBe(900);
    expect(a.slaCompliant).toBe(true);
  });

  it("enforces fail-closed auth 401/403, spoofed header rejection, and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF24List(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        headers: {
          "x-tenant-id": "tenant-spoof",
          "x-user-role": "owner",
        },
      }),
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

    const forbidden = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ templateKey: "", blocks: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, immutable ledger, CloudEvents 1.0, and SSE", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f24" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      pageCount: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.pageCount).toBe(2);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F24_EVENT_TYPE);
    expect(usageLedger.entries).toEqual([2]);

    const replay = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f24" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f24" },
        body: JSON.stringify({ ...VALID_PAYLOAD, templateKey: "other-template" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF24Patch(
      new Request(`https://app.test/api/v2/prod/pdf-export/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF24Patch(
      new Request(`https://app.test/api/v2/prod/pdf-export/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED", footerText: "Updated Footer" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("REVIEWED");

    const stream = await handleF24Stream(
      new Request(`https://app.test/api/v2/prod/pdf-export/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await stream.text();
    expect(sseText).toContain(F24_EVENT_TYPE);

    const idor = await handleF24Get(
      new Request(`https://app.test/api/v2/prod/pdf-export/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF24Delete(
      new Request(`https://app.test/api/v2/prod/pdf-export/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f24" },
        body: JSON.stringify({ ...VALID_PAYLOAD, templateKey: "mutated-template" }),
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

    const first = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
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
      result: { slaThresholdMs: number; slaCompliant: boolean };
    };
    expect(json.status).toBe("DEGRADED_ACTIVE");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.slaThresholdMs).toBe(500);
    expect(json.result.slaCompliant).toBe(true);

    const limited = await handleF24Create(
      new Request("https://app.test/api/v2/prod/pdf-export", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
