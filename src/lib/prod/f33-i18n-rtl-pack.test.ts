import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { I18nOverrideBundleRow } from "@/lib/prod/batch07-repositories";
import {
  analyzeIcuMessage,
  compileI18nBundle,
  detectTextDirection,
  F33_EVENT_TYPE,
  F33_MAX_GZIP_BYTES,
  handleF33Create,
  handleF33Delete,
  handleF33Get,
  handleF33List,
  handleF33Patch,
  handleF33Stream,
} from "@/lib/prod/f33-i18n-rtl-pack";

const TEST_HMAC = new Uint8Array(32).fill(33);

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
  I18nOverrideBundleRow,
  { readonly localeCode: string; readonly gzipBytes: number }
> {
  const store = new Map<string, I18nOverrideBundleRow>();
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
      input: CreateStateInput & { readonly localeCode: string; readonly gzipBytes: number },
    ) {
      const row: I18nOverrideBundleRow = {
        id: `f33-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        localeCode: input.localeCode,
        gzipBytes: input.gzipBytes,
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
      input: UpdateStateInput & { readonly localeCode?: string; readonly gzipBytes?: number },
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
      const next: I18nOverrideBundleRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        localeCode: input.localeCode ?? row.localeCode,
        gzipBytes: input.gzipBytes ?? row.gzipBytes,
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

const VALID_RTL_PAYLOAD = {
  localeCode: "ar-SA",
  namespace: "interview.core",
  regionalProfile: "GDPR" as const,
  currencyCode: "SAR",
  messages: {
    "greeting.welcome": "مرحبا {candidateName}",
    "schedule.count": "{count, plural, =0 {لا توجد مقابلات} one {مقابلة واحدة} other {# مقابلات}}",
  },
  fallbackLocale: "en-US",
  simulateDegraded: false,
};

describe("R06-F33 Full i18n, RTL & Regional Compliance Pack", () => {
  it("detects RTL/LTR direction, validates ICU placeholders, and compresses with real gzipSync under 15KB", () => {
    expect(detectTextDirection("ar-SA")).toBe("rtl");
    expect(detectTextDirection("he-IL")).toBe("rtl");
    expect(detectTextDirection("fa-IR")).toBe("rtl");
    expect(detectTextDirection("ur-PK")).toBe("rtl");
    expect(detectTextDirection("en-US")).toBe("ltr");
    expect(detectTextDirection("hi-IN")).toBe("ltr");

    const badIcu = analyzeIcuMessage("broken", "Hello {name");
    expect(badIcu.balanced).toBe(false);

    const compiled = compileI18nBundle(VALID_RTL_PAYLOAD, false);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.result.direction).toBe("rtl");
    expect(compiled.result.icuBalanced).toBe(true);
    expect(compiled.result.extractedPlaceholders).toEqual(["candidateName", "count"]);
    expect(compiled.result.gzipBytes).toBeGreaterThan(0);
    expect(compiled.result.gzipBytes).toBeLessThan(F33_MAX_GZIP_BYTES);
    expect(compiled.result.gzipSlaMet).toBe(true);
    expect(compiled.result.bundleDigestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(compiled.result.complianceFlags).toContain("BIDI_LAYOUT_REQUIRED");
    expect(compiled.result.complianceFlags).toContain("EU_DATA_MINIMIZATION");
  });

  it("enforces fail-closed auth 401/403, Zod 400, and ICU imbalance 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF33List(new Request("https://app.test/api/v2/prod/i18n-rtl-pack"), {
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

    const forbidden = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_RTL_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalidZod = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ localeCode: "x", messages: {} }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalidZod.status).toBe(400);

    const invalidIcu = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_RTL_PAYLOAD,
          messages: { bad: "Hello {unclosed" },
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalidIcu.status).toBe(400);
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

    const created = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f33" },
        body: JSON.stringify(VALID_RTL_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      localeCode: string;
      gzipBytes: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("COMPILED");
    expect(createdJson.localeCode).toBe("ar-SA");
    expect(createdJson.gzipBytes).toBeLessThan(F33_MAX_GZIP_BYTES);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F33_EVENT_TYPE);

    const replay = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f33" },
        body: JSON.stringify(VALID_RTL_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f33" },
        body: JSON.stringify({ ...VALID_RTL_PAYLOAD, currencyCode: "AED" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF33Patch(
      new Request(`https://app.test/api/v2/prod/i18n-rtl-pack/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "PUBLISHED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF33Patch(
      new Request(`https://app.test/api/v2/prod/i18n-rtl-pack/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: 1,
          regionalProfile: "DPDP",
          status: "PUBLISHED",
        }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("PUBLISHED");

    const stream = await handleF33Stream(
      new Request(`https://app.test/api/v2/prod/i18n-rtl-pack/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF33Get(
      new Request(`https://app.test/api/v2/prod/i18n-rtl-pack/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF33Delete(
      new Request(`https://app.test/api/v2/prod/i18n-rtl-pack/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f33" },
        body: JSON.stringify({ ...VALID_RTL_PAYLOAD, currencyCode: "EUR" }),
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

    const first = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_RTL_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      localeCode: string;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.localeCode).toBe("en-US");
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF33Create(
      new Request("https://app.test/api/v2/prod/i18n-rtl-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_RTL_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
