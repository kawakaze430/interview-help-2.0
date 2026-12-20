import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CohortPrepPackRow } from "@/lib/prod/batch15-repositories";
import {
  computeCohortPackChecksum,
  evaluateCohortPrepPack,
  handleF75Create,
  handleF75Delete,
  handleF75Get,
  handleF75List,
  handleF75Patch,
  handleF75Stream,
} from "@/lib/prod/f75-cohort-prep-pack";

const TEST_HMAC = new Uint8Array(32).fill(75);

function makeAuthDeps(
  role: "owner" | "admin" | "member" | "viewer" = "member",
  tenantId = "tenant-a",
  actorId = "student-1",
) {
  return {
    getSessionFn: async () => ({
      userId: actorId,
      role: "user",
      email: `${actorId}@example.com`,
      persistent: false,
      issuedAt: new Date("2026-12-18T00:00:00Z"),
      expiresAt: new Date("2026-12-25T00:00:00Z"),
    }),
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => ({
      actorId,
      tenantId,
      roles: [role],
      permissions: ["prod:read", "prod:write"],
      status: "active" as const,
    }),
    getBearerSigningKey: () => TEST_HMAC,
  };
}

function makeFakeRepo(): FeatureStateRepository<
  CohortPrepPackRow,
  { readonly packSignatureValid: boolean; readonly adminReadBlocked: boolean }
> {
  const store = new Map<string, CohortPrepPackRow>();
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
        readonly packSignatureValid: boolean;
        readonly adminReadBlocked: boolean;
      },
    ) {
      const row: CohortPrepPackRow = {
        id: `f75-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        packSignatureValid: input.packSignatureValid,
        adminReadBlocked: input.adminReadBlocked,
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
        readonly packSignatureValid?: boolean;
        readonly adminReadBlocked?: boolean;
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
      const next: CohortPrepPackRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        packSignatureValid: input.packSignatureValid ?? row.packSignatureValid,
        adminReadBlocked: input.adminReadBlocked ?? row.adminReadBlocked,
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

const PACK_PROMPTS = [
  "Design a rate limiter for a distributed API gateway.",
  "Explain a conflict you resolved while migrating a production schema.",
];

const VALID_CHECKSUM = computeCohortPackChecksum(
  "IIT Bootcamp Cohort 2027",
  "pack-sysdesign-01",
  PACK_PROMPTS,
);

const VALID_PAYLOAD = {
  institutionName: "IIT Bootcamp Cohort 2027",
  packId: "pack-sysdesign-01",
  packPrompts: PACK_PROMPTS,
  packChecksumSha256: VALID_CHECKSUM,
  studentOwnedOnly: true as const,
  simulateDegraded: false,
};

describe("R06-F75 Candidate-Owned Cohort Prep Packs", () => {
  it("verifies valid signed pack checksum and flags mismatched checksums", () => {
    const valid = evaluateCohortPrepPack(VALID_PAYLOAD, "student-1", false);
    expect(valid.packSignatureValid).toBe(true);
    expect(valid.signatureMode).toBe("VERIFIED_CALLER_CHECKSUM");
    expect(valid.adminReadBlocked).toBe(true);
    expect(valid.readOnly).toBe(true);
    expect(valid.ownerActorId).toBe("student-1");

    const invalid = evaluateCohortPrepPack(
      { ...VALID_PAYLOAD, packChecksumSha256: "f".repeat(64) },
      "student-1",
      false,
    );
    expect(invalid.packSignatureValid).toBe(false);
    expect(invalid.signatureMode).toBe("MISMATCH");

    const computed = evaluateCohortPrepPack(
      {
        institutionName: VALID_PAYLOAD.institutionName,
        packId: VALID_PAYLOAD.packId,
        packPrompts: PACK_PROMPTS,
        studentOwnedOnly: true,
        simulateDegraded: false,
      },
      "student-1",
      false,
    );
    expect(computed.packSignatureValid).toBe(true);
    expect(computed.signatureMode).toBe("SERVER_COMPUTED_CHECKSUM");
    expect(computed.packChecksumSha256).toBe(VALID_CHECKSUM);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF75List(new Request("https://app.test/api/v2/prod/cohort-prep-pack"), {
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

    const forbidden = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          institutionName: "Bad Cohort",
          packId: "p1",
          packPrompts: ["Prompt"],
          studentOwnedOnly: false,
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member") },
    );
    expect(invalid.status).toBe(400);
  });

  it("blocks admin reads on student-owned packs (403), supports idempotency 201/200/409, optimistic lock 200/409, soft delete 404 resurrection, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const studentDeps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("member", "tenant-a", "student-1"),
      hmacKey: TEST_HMAC,
    };
    const adminSameTenantDeps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("admin", "tenant-a", "institution-admin-1"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f75" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      studentDeps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      packSignatureValid: boolean;
      adminReadBlocked: boolean;
      ownerActorId: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("IMPORTED_READ_ONLY");
    expect(createdJson.packSignatureValid).toBe(true);
    expect(createdJson.adminReadBlocked).toBe(true);
    expect(createdJson.ownerActorId).toBe("student-1");
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe("com.vitatalent.r06.candidate_owned_cohort_prep_packs.v1");

    const adminGet = await handleF75Get(
      new Request(`https://app.test/api/v2/prod/cohort-prep-pack/${createdJson.id}`),
      createdJson.id,
      adminSameTenantDeps,
    );
    expect(adminGet.status).toBe(403);
    const adminGetJson = (await adminGet.json()) as { error: { code: string } };
    expect(adminGetJson.error.code).toBe("STUDENT_OWNED_DATA_DENIED");

    const adminList = await handleF75List(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack"),
      adminSameTenantDeps,
    );
    expect(adminList.status).toBe(200);
    const adminListJson = (await adminList.json()) as { count: number };
    expect(adminListJson.count).toBe(0);

    const replay = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f75" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      studentDeps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f75" },
        body: JSON.stringify({ ...VALID_PAYLOAD, packId: "pack-different" }),
      }),
      studentDeps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF75Patch(
      new Request(`https://app.test/api/v2/prod/cohort-prep-pack/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "ARCHIVED" }),
      }),
      createdJson.id,
      studentDeps,
    );
    expect(badVer.status).toBe(409);

    const okPatch = await handleF75Patch(
      new Request(`https://app.test/api/v2/prod/cohort-prep-pack/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "IMPORTED_READ_ONLY" }),
      }),
      createdJson.id,
      studentDeps,
    );
    expect(okPatch.status).toBe(200);

    const stream = await handleF75Stream(
      new Request(`https://app.test/api/v2/prod/cohort-prep-pack/${createdJson.id}/stream`),
      createdJson.id,
      studentDeps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF75Get(
      new Request(`https://app.test/api/v2/prod/cohort-prep-pack/${createdJson.id}`),
      createdJson.id,
      { ...studentDeps, authDeps: makeAuthDeps("owner", "tenant-b", "student-1") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF75Delete(
      new Request(`https://app.test/api/v2/prod/cohort-prep-pack/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      studentDeps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f75" },
        body: JSON.stringify({ ...VALID_PAYLOAD, packId: "pack-resurrect" }),
      }),
      studentDeps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("member", "tenant-a", "student-1"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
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

    const limited = await handleF75Create(
      new Request("https://app.test/api/v2/prod/cohort-prep-pack", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
