import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { EyeContactFramingCheckRow } from "@/lib/prod/batch14-repositories";
import {
  evaluateEyeContactFraming,
  F66_EVENT_TYPE,
  handleF66Create,
  handleF66Delete,
  handleF66Get,
  handleF66List,
  handleF66Patch,
  handleF66Stream,
} from "@/lib/prod/f66-eye-contact-coach";

const TEST_HMAC = new Uint8Array(32).fill(66);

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
  EyeContactFramingCheckRow,
  { readonly eyeContactScorePct: number; readonly uploadedVideoBytes: number }
> {
  const store = new Map<string, EyeContactFramingCheckRow>();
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
        readonly eyeContactScorePct: number;
        readonly uploadedVideoBytes: number;
      },
    ) {
      const row: EyeContactFramingCheckRow = {
        id: `f66-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        eyeContactScorePct: input.eyeContactScorePct,
        uploadedVideoBytes: input.uploadedVideoBytes,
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
        readonly eyeContactScorePct?: number;
        readonly uploadedVideoBytes?: number;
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
      const next: EyeContactFramingCheckRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        eyeContactScorePct: input.eyeContactScorePct ?? row.eyeContactScorePct,
        uploadedVideoBytes: input.uploadedVideoBytes ?? row.uploadedVideoBytes,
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
  lightingLux: 320,
  eyeLineOffsetDeg: 2,
  postureTiltDeg: 1.5,
  frameRateFps: 30,
  uploadedVideoBytes: 0 as const,
  simulateDegraded: false,
};

const ADJUSTMENT_PAYLOAD = {
  lightingLux: 60,
  eyeLineOffsetDeg: 14,
  postureTiltDeg: 8,
  frameRateFps: 18,
  uploadedVideoBytes: 0 as const,
  simulateDegraded: false,
};

describe("R06-F66 Local On-Device Eye-Contact & Framing Coach", () => {
  it("scores optimal 30fps local telemetry with zero video uploaded and emits framing fixes when off-target", () => {
    const optimal = evaluateEyeContactFraming(VALID_PAYLOAD, false);
    expect(optimal.privacyVerified).toBe(true);
    expect(optimal.uploadedVideoBytes).toBe(0);
    expect(optimal.meets30FpsTarget).toBe(true);
    expect(optimal.eyeContactScorePct).toBeGreaterThanOrEqual(90);
    expect(optimal.fixes).toHaveLength(0);

    const needsFix = evaluateEyeContactFraming(ADJUSTMENT_PAYLOAD, false);
    expect(needsFix.privacyVerified).toBe(true);
    expect(needsFix.meets30FpsTarget).toBe(false);
    expect(needsFix.eyeContactScorePct).toBeLessThan(optimal.eyeContactScorePct);
    expect(needsFix.fixes.map((f) => f.dimension)).toEqual([
      "EYE_LINE",
      "POSTURE",
      "LIGHTING",
      "FRAME_RATE",
    ]);
  });

  it("enforces fail-closed auth 401/403 and Zod 400 rejecting non-zero uploadedVideoBytes", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF66List(
      new Request("https://app.test/api/v2/prod/eye-contact-coach"),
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

    const forbidden = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const nonZeroUpload = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, uploadedVideoBytes: 1024 }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(nonZeroUpload.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f66" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      uploadedVideoBytes: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("OPTIMAL");
    expect(createdJson.uploadedVideoBytes).toBe(0);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F66_EVENT_TYPE);

    const replay = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f66" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f66" },
        body: JSON.stringify(ADJUSTMENT_PAYLOAD),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF66Patch(
      new Request(`https://app.test/api/v2/prod/eye-contact-coach/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "CALIBRATED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF66Patch(
      new Request(`https://app.test/api/v2/prod/eye-contact-coach/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "CALIBRATED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("CALIBRATED");

    const stream = await handleF66Stream(
      new Request(`https://app.test/api/v2/prod/eye-contact-coach/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF66Get(
      new Request(`https://app.test/api/v2/prod/eye-contact-coach/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF66Delete(
      new Request(`https://app.test/api/v2/prod/eye-contact-coach/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f66" },
        body: JSON.stringify(ADJUSTMENT_PAYLOAD),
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

    const first = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF66Create(
      new Request("https://app.test/api/v2/prod/eye-contact-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
