import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { MultiPersonaPanelSessionRow } from "@/lib/prod/batch10-repositories";
import {
  F49_EVENT_TYPE,
  handleF49Create,
  handleF49Delete,
  handleF49Get,
  handleF49List,
  handleF49Patch,
  handleF49Stream,
  type MultiPersonaPanelResult,
  simulateMultiPersonaPanel,
} from "@/lib/prod/f49-multi-persona-panel";

const TEST_HMAC = new Uint8Array(32).fill(49);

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
      issuedAt: new Date("2026-12-19T00:00:00Z"),
      expiresAt: new Date("2026-12-26T00:00:00Z"),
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
  MultiPersonaPanelSessionRow,
  { readonly panelistCount: number; readonly crossProbeCount: number }
> {
  const store = new Map<string, MultiPersonaPanelSessionRow>();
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
      input: CreateStateInput & { readonly panelistCount: number; readonly crossProbeCount: number },
    ) {
      const row: MultiPersonaPanelSessionRow = {
        id: `f49-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        panelistCount: input.panelistCount,
        crossProbeCount: input.crossProbeCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: new Date("2026-12-19T00:00:00Z"),
        updatedAt: new Date("2026-12-19T00:00:00Z"),
      };
      store.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & {
        readonly panelistCount?: number;
        readonly crossProbeCount?: number;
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
      const next: MultiPersonaPanelSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        panelistCount: input.panelistCount ?? row.panelistCount,
        crossProbeCount: input.crossProbeCount ?? row.crossProbeCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: row.version + 1,
        updatedAt: new Date("2026-12-19T00:01:00Z"),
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
  topic: "Multi-region checkout queue migration",
  candidatePriorAnswer:
    "We split checkout writes into regional Kafka partitions with idempotent consumers and gradual canary rollouts.",
  panelists: [
    { persona: "EM" as const, voiceId: "voice-em-alpha" },
    { persona: "PM" as const, voiceId: "voice-pm-beta" },
    { persona: "STAFF_ENG" as const, voiceId: "voice-staff-gamma" },
  ],
  maxRounds: 3,
  simulateDegraded: false,
};

describe("R06-F49 Multi-Persona Panel Simulator", () => {
  it("runs a 3-panelist FSM with distinct voices and chained cross-functional probes", () => {
    const res = simulateMultiPersonaPanel(VALID_PAYLOAD, false);
    expect(res.panelistCount).toBe(3);
    expect(res.crossProbeCount).toBe(3);
    expect(res.distinctVoicesVerified).toBe(true);
    expect(res.coherenceScore).toBeGreaterThanOrEqual(80);
    expect(res.probes.map((p) => p.persona)).toEqual(["EM", "PM", "STAFF_ENG"]);
    expect(res.probes[0].referencesPriorPersona).toBeNull();
    expect(res.probes[1].referencesPriorPersona).toBe("EM");
    expect(res.probes[2].referencesPriorPersona).toBe("PM");
    expect(res.probes[1].question).toContain("Building on the EM perspective");
    expect(res.probes[2].question).toContain("Building on the PM perspective");
    expect(res.probes[0].question).toContain("regional Kafka partitions");
  });

  it("enforces fail-closed auth 401/403 and Zod 400 including duplicate voice ID rejection", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF49List(new Request("https://app.test/api/v2/prod/multi-persona-panel"), {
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

    const forbidden = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const duplicateVoice = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          panelists: [
            { persona: "EM", voiceId: "voice-shared" },
            { persona: "PM", voiceId: "VOICE-SHARED" },
            { persona: "STAFF_ENG", voiceId: "voice-staff-gamma" },
          ],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(duplicateVoice.status).toBe(400);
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

    const created = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f49" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      panelistCount: number;
      crossProbeCount: number;
      auditChecksum: string;
      result: MultiPersonaPanelResult;
      event: { specversion: string; type: string };
    };
    expect(createdJson.panelistCount).toBe(3);
    expect(createdJson.crossProbeCount).toBe(3);
    expect(createdJson.result.distinctVoicesVerified).toBe(true);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F49_EVENT_TYPE);

    const replay = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f49" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f49" },
        body: JSON.stringify({ ...VALID_PAYLOAD, maxRounds: 6 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF49Patch(
      new Request(`https://app.test/api/v2/prod/multi-persona-panel/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF49Patch(
      new Request(`https://app.test/api/v2/prod/multi-persona-panel/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF49Stream(
      new Request(`https://app.test/api/v2/prod/multi-persona-panel/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF49Get(
      new Request(`https://app.test/api/v2/prod/multi-persona-panel/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF49Delete(
      new Request(`https://app.test/api/v2/prod/multi-persona-panel/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f49" },
        body: JSON.stringify({ ...VALID_PAYLOAD, topic: "Different topic after delete" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded template fallback under 500ms", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const start = performance.now();
    const first = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f49-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    const elapsedMs = performance.now() - start;
    expect(first.status).toBe(201);
    expect(elapsedMs).toBeLessThan(500);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_TEMPLATE_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF49Create(
      new Request("https://app.test/api/v2/prod/multi-persona-panel", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f49-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
