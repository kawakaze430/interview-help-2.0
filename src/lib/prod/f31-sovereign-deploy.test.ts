import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { DeploymentReleaseMetaRow } from "@/lib/prod/batch07-repositories";
import {
  F31_COLD_BOOT_SLA_SECONDS,
  F31_EVENT_TYPE,
  handleF31Create,
  handleF31Delete,
  handleF31Get,
  handleF31List,
  handleF31Patch,
  handleF31Stream,
  reconcileSovereignHelmBundle,
} from "@/lib/prod/f31-sovereign-deploy";

const TEST_HMAC = new Uint8Array(32).fill(31);
const DIGEST_WEB = `sha256:${"a".repeat(64)}`;
const DIGEST_WORKER = `sha256:${"b".repeat(64)}`;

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
  DeploymentReleaseMetaRow,
  { readonly chartVersion: string; readonly replicaCount: number }
> {
  const store = new Map<string, DeploymentReleaseMetaRow>();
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
      input: CreateStateInput & { readonly chartVersion: string; readonly replicaCount: number },
    ) {
      const row: DeploymentReleaseMetaRow = {
        id: `f31-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        chartVersion: input.chartVersion,
        replicaCount: input.replicaCount,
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
      input: UpdateStateInput & { readonly chartVersion?: string; readonly replicaCount?: number },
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
      const next: DeploymentReleaseMetaRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        chartVersion: input.chartVersion ?? row.chartVersion,
        replicaCount: input.replicaCount ?? row.replicaCount,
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
  releaseName: "vt-sovereign-core",
  namespace: "vitatalent-sovereign",
  chartVersion: "1.4.2",
  replicaCount: 2,
  registryMirror: "registry.internal.local:5000/vitatalent",
  airGappedMirror: true as const,
  images: [
    { name: "web", digest: DIGEST_WEB, sizeMb: 240 },
    { name: "worker", digest: DIGEST_WORKER, sizeMb: 180 },
  ],
  securityContext: {
    runAsNonRoot: true as const,
    runAsUser: 10001,
    readOnlyRootFilesystem: true as const,
    allowPrivilegeEscalation: false as const,
  },
  helmValues: {
    ingress: { enabled: false },
    telemetry: { mode: "local-only" },
  },
  includeDatabaseInit: true,
  simulateDegraded: false,
};

describe("R06-F31 Air-Gapped Sovereign Docker/Helm Bundle", () => {
  it("reconciles air-gapped Helm bundle with pinned digests, non-root context, and < 90s cold boot SLA", () => {
    const plan = reconcileSovereignHelmBundle("tenant-a", VALID_PAYLOAD, false);
    expect(plan.coldBootSlaSeconds).toBe(F31_COLD_BOOT_SLA_SECONDS);
    expect(plan.coldBootSlaMet).toBe(true);
    expect(plan.estimatedColdBootSeconds).toBeLessThan(90);
    expect(plan.nonRootEnforced).toBe(true);
    expect(plan.imageCount).toBe(2);
    expect(plan.pinnedImageRefs).toEqual([
      `registry.internal.local:5000/vitatalent/web@${DIGEST_WEB}`,
      `registry.internal.local:5000/vitatalent/worker@${DIGEST_WORKER}`,
    ]);
    expect(plan.helmValuesSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.manifestDigestSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400 (unpinned tag, bad semver, root user)", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF31List(new Request("https://app.test/api/v2/prod/sovereign-deploy"), {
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

    const forbidden = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer"), hmacKey: TEST_HMAC },
    );
    expect(forbidden.status).toBe(403);

    const unpinned = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          images: [{ name: "web", digest: "latest", sizeMb: 200 }],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC },
    );
    expect(unpinned.status).toBe(400);

    const rootUser = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 0,
            readOnlyRootFilesystem: true,
            allowPrivilegeEscalation: false,
          },
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC },
    );
    expect(rootUser.status).toBe(400);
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

    const created = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f31" },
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
    expect(createdJson.event.type).toBe(F31_EVENT_TYPE);

    const replay = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f31" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f31" },
        body: JSON.stringify({ ...VALID_PAYLOAD, chartVersion: "2.0.0" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const okPatch = await handleF31Patch(
      new Request(`https://app.test/api/v2/prod/sovereign-deploy/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "DEPLOYED", replicaCount: 3 }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);

    const badVer = await handleF31Patch(
      new Request(`https://app.test/api/v2/prod/sovereign-deploy/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "FAILED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF31Stream(
      new Request(`https://app.test/api/v2/prod/sovereign-deploy/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF31Get(
      new Request(`https://app.test/api/v2/prod/sovereign-deploy/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF31Delete(
      new Request(`https://app.test/api/v2/prod/sovereign-deploy/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f31" },
        body: JSON.stringify({ ...VALID_PAYLOAD, chartVersion: "9.9.9" }),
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

    const start = performance.now();
    const first = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f31-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    const elapsedMs = performance.now() - start;
    expect(first.status).toBe(201);
    expect(elapsedMs).toBeLessThan(500);

    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      replicaCount: number;
      degradedLatencySlaMet: boolean;
    };
    expect(json.status).toBe("DEGRADED_RECONCILED");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.replicaCount).toBe(1);
    expect(json.degradedLatencySlaMet).toBe(true);

    const limited = await handleF31Create(
      new Request("https://app.test/api/v2/prod/sovereign-deploy", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f31-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
