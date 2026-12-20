import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ConsentDisclosureLogRow } from "@/lib/prod/batch09-repositories";
import {
  evaluateConsentDisclosure,
  handleF44Create,
  handleF44Delete,
  handleF44Get,
  handleF44List,
  handleF44Patch,
  handleF44Stream,
  verifyConsentReceipt,
} from "@/lib/prod/f44-consent-disclosure";

const TEST_HMAC = new Uint8Array(32).fill(44);
const TEST_RECEIPT_KEY = new Uint8Array(32).fill(88);

function makeAuthDeps(role: "owner" | "admin" | "member" | "viewer" = "owner", tenantId = "tenant-a") {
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
  ConsentDisclosureLogRow,
  { readonly policyMode: string; readonly covertHooksBlocked: number }
> {
  const store = new Map<string, ConsentDisclosureLogRow>();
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
      input: CreateStateInput & { readonly policyMode: string; readonly covertHooksBlocked: number },
    ) {
      const row: ConsentDisclosureLogRow = {
        id: `f44-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        policyMode: input.policyMode,
        covertHooksBlocked: input.covertHooksBlocked,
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
      input: UpdateStateInput & { readonly policyMode?: string; readonly covertHooksBlocked?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: ConsentDisclosureLogRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        policyMode: input.policyMode ?? row.policyMode,
        covertHooksBlocked: input.covertHooksBlocked ?? row.covertHooksBlocked,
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
  policyMode: "MEETING_SAFE_DISCLOSED" as const,
  meetingPlatform: "zoom" as const,
  visibleBadgeText: "Dossier Notes (Disclosed to All Participants)",
  requestedWindowHooks: ["visible_note_sidebar", "screen_capture_exclusion", "hidden_overlay_flag"],
  participantsNotified: true,
  simulateDegraded: false,
};

describe("R06-F44 Consent-Transparent Disclosure Mode", () => {
  it("blocks all covert/hidden window hooks and signs verifiable HKDF consent receipts", () => {
    const res = evaluateConsentDisclosure("tenant-a", VALID_PAYLOAD, false, TEST_RECEIPT_KEY);
    expect(res.activeHiddenWindowHooks).toBe(0);
    expect(res.zeroHiddenHooksVerified).toBe(true);
    expect(res.blockedCovertHooks).toEqual(["screen_capture_exclusion", "hidden_overlay_flag"]);
    expect(res.allowedWindowHooks).toEqual(["visible_note_sidebar"]);
    expect(
      verifyConsentReceipt(
        "tenant-a",
        res.policyMode,
        res.meetingPlatform,
        res.visibleBadgeText,
        res.activeHiddenWindowHooks,
        res.consentReceiptSignatureHex,
        TEST_RECEIPT_KEY,
      ),
    ).toBe(true);
    expect(
      verifyConsentReceipt(
        "tenant-b",
        res.policyMode,
        res.meetingPlatform,
        res.visibleBadgeText,
        res.activeHiddenWindowHooks,
        res.consentReceiptSignatureHex,
        TEST_RECEIPT_KEY,
      ),
    ).toBe(false);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF44List(new Request("https://app.test/api/v2/prod/consent-disclosure"), {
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

    const forbidden = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer"), consentReceiptKey: TEST_RECEIPT_KEY },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ policyMode: "INVALID", visibleBadgeText: "no" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), consentReceiptKey: TEST_RECEIPT_KEY },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
      consentReceiptKey: TEST_RECEIPT_KEY,
    };

    const created = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f44" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; covertHooksBlocked: number; event: { specversion: string } };
    expect(createdJson.covertHooksBlocked).toBe(2);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f44" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f44" },
        body: JSON.stringify({ ...VALID_PAYLOAD, meetingPlatform: "teams" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF44Patch(
      new Request(`https://app.test/api/v2/prod/consent-disclosure/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVOKED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF44Stream(
      new Request(`https://app.test/api/v2/prod/consent-disclosure/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF44Get(
      new Request(`https://app.test/api/v2/prod/consent-disclosure/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF44Delete(
      new Request(`https://app.test/api/v2/prod/consent-disclosure/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f44" },
        body: JSON.stringify({ ...VALID_PAYLOAD, meetingPlatform: "webex" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded strict-safe fallback", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
      consentReceiptKey: TEST_RECEIPT_KEY,
    };

    const first = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; policyMode: string };
    expect(json.status).toBe("DEGRADED_SAFE_LOCK");
    expect(json.policyMode).toBe("STRICT_NO_CAPTURE");

    const limited = await handleF44Create(
      new Request("https://app.test/api/v2/prod/consent-disclosure", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
