import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { McpToolInvocationRow } from "@/lib/prod/batch03-repositories";

import {
  evaluateCapabilityScopes,
  F12_CONTRACT_ID,
  F12_EVENT_TYPE,
  F12_FEATURE_CODE,
  F12_PROXY_OVERHEAD_BUDGET_MS,
  handleF12Create,
  handleF12Delete,
  handleF12Get,
  handleF12List,
  handleF12Patch,
  handleF12Stream,
  parseCapabilityScopeHeader,
  transitionHitlApproval,
  validateMcpToolParameters,
} from "./f12-mcp-gateway";

const TEST_HMAC = new Uint8Array(32).fill(77);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, McpToolInvocationRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    McpToolInvocationRow,
    { readonly toolName: string; readonly approvalStatus: string }
  > = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const r of rows.values()) {
        if (r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) return r;
      }
      return null;
    },
    async findById(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return null;
      return r;
    },
    async list(tenantId) {
      return Array.from(rows.values()).filter((r) => r.tenantId === tenantId && r.deletedAt === null);
    },
    async create(input: CreateStateInput & { toolName: string; approvalStatus: string }) {
      const now = new Date();
      const row: McpToolInvocationRow = {
        id: `f12-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        toolName: input.toolName,
        approvalStatus: input.approvalStatus,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { toolName?: string; approvalStatus?: string },
    ) {
      const r = rows.get(input.id);
      if (!r || r.tenantId !== input.tenantId || r.deletedAt !== null || r.version !== input.expectedVersion) {
        return null;
      }
      const next: McpToolInvocationRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        toolName: input.toolName ?? r.toolName,
        approvalStatus: input.approvalStatus ?? r.approvalStatus,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        version: r.version + 1,
        updatedAt: new Date(),
      };
      rows.set(next.id, next);
      return next;
    },
    async softDelete(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return false;
      rows.set(id, { ...r, deletedAt: new Date(), status: "ARCHIVED" });
      return true;
    },
  };

  const usageLedger: ProdUsageLedgerRepository = {
    async recordUsage(u) {
      usage.push({ tenantId: u.tenantId, featureCode: u.featureCode, unitsConsumed: u.unitsConsumed });
    },
    async sumUsage(tenantId, featureCode) {
      return usage
        .filter((u) => u.tenantId === tenantId && u.featureCode === featureCode)
        .reduce((acc, u) => acc + u.unitsConsumed, 0);
    },
  };

  const authDeps: ProdAuthDeps = {
    getSessionFn: async () => null,
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => null,
    getBearerSigningKey: () => TEST_HMAC,
  };

  const makeAuth = (tenantId: string, actorId: string, roles: readonly ProdRole[]) => ({
    authorization: `Bearer ${signProdBearerToken({ tenantId, actorId, roles, exp: Math.floor(Date.now() / 1000) + 300 }, TEST_HMAC)}`,
  });

  return {
    deps: {
      repo,
      usageLedger,
      authDeps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0),
      hmacKey: TEST_HMAC,
    },
    usageLedger,
    makeAuth,
  };
}

describe("R06-F12 Typed MCP Server & Tool-Schema Contract (OWN-20)", () => {
  it("validates strict tool parameter schemas and blocks prototype pollution keys", () => {
    const schema = {
      schemaVersion: "1.0.0",
      additionalProperties: false,
      properties: {
        query: { type: "string" as const, required: true, minLength: 2, maxLength: 64 },
        limit: { type: "number" as const, required: false },
      },
    };

    const ok = validateMcpToolParameters(schema, { query: "staff engineer", limit: 10 });
    expect(ok.valid).toBe(true);
    expect(ok.prototypeKeyBlocked).toBe(false);

    const badMissing = validateMcpToolParameters(schema, { limit: 5 });
    expect(badMissing.valid).toBe(false);
    expect(badMissing.errors[0]).toContain("Missing required parameter");

    const badLength = validateMcpToolParameters(schema, { query: "a" });
    expect(badLength.valid).toBe(false);
    expect(badLength.errors[0]).toContain("length must be >=");

    const badExtra = validateMcpToolParameters(schema, { query: "ok", extra: true });
    expect(badExtra.valid).toBe(false);
    expect(badExtra.errors[0]).toContain("Unexpected parameter");

    const protoObj = JSON.parse('{"query":"ok","__proto__":{"polluted":true}}') as Record<string, unknown>;
    const blockedProto = validateMcpToolParameters(schema, protoObj);
    expect(blockedProto.valid).toBe(false);
    expect(blockedProto.prototypeKeyBlocked).toBe(true);

    const blockedConstructor = validateMcpToolParameters(schema, {
      query: "ok",
      constructor: { prototype: {} },
    });
    expect(blockedConstructor.valid).toBe(false);
    expect(blockedConstructor.prototypeKeyBlocked).toBe(true);
  });

  it("evaluates capability scope intersections and HITL approval transitions", () => {
    const parsedScopes = parseCapabilityScopeHeader("mcp:read, mcp:write mcp:audit");
    expect(parsedScopes).toEqual(["mcp:audit", "mcp:read", "mcp:write"]);

    const allowed = evaluateCapabilityScopes(["mcp:read", "mcp:write"], parsedScopes);
    expect(allowed.authorized).toBe(true);
    expect(allowed.missingScopes).toEqual([]);

    const denied = evaluateCapabilityScopes(["mcp:read", "mcp:admin"], parsedScopes);
    expect(denied.authorized).toBe(false);
    expect(denied.missingScopes).toEqual(["mcp:admin"]);

    expect(transitionHitlApproval("PENDING_APPROVAL", "APPROVED").ok).toBe(true);
    expect(transitionHitlApproval("PENDING_APPROVAL", "DENIED").ok).toBe(true);
    expect(transitionHitlApproval("PENDING_APPROVAL", "EXPIRED").ok).toBe(true);
    expect(transitionHitlApproval("APPROVED", "DENIED").ok).toBe(false);
    expect(transitionHitlApproval("DENIED", "APPROVED").ok).toBe(false);
    expect(transitionHitlApproval("EXPIRED", "APPROVED").ok).toBe(false);
  });

  it("enforces fail-closed auth (401/403), rejects spoofed headers, Zod 400, prototype pollution 400, and capability scope 403", async () => {
    const { deps, makeAuth } = createHarness();
    const unauth = await handleF12List(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        headers: { "x-tenant-id": "spoof", "x-actor-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerCreate = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({ toolName: "mcp.search" }),
      }),
      deps,
    );
    expect(viewerCreate.status).toBe(403);

    const authMember = makeAuth("t1", "u2", ["member"]);

    const zodBad = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: { "content-type": "application/json", ...authMember },
        body: JSON.stringify({ toolName: "!" }),
      }),
      deps,
    );
    expect(zodBad.status).toBe(400);

    const protoBad = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: { "content-type": "application/json", ...authMember },
        body: '{"toolName":"mcp.search","toolArguments":{"__proto__":{"isAdmin":true}}}',
      }),
      deps,
    );
    expect(protoBad.status).toBe(400);
    const protoBody = (await protoBad.json()) as { error: { code: string } };
    expect(protoBody.error.code).toBe("PROTOTYPE_POLLUTION_BLOCKED");

    const scopeDenied = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-capability-scope": "mcp:read",
          ...authMember,
        },
        body: JSON.stringify({
          toolName: "mcp.deploy",
          mutating: true,
          riskLevel: "high",
          requiredScopes: ["mcp:read", "mcp:deploy"],
        }),
      }),
      deps,
    );
    expect(scopeDenied.status).toBe(403);
    const scopeBody = (await scopeDenied.json()) as { error: { code: string; missingScopes: string[] } };
    expect(scopeBody.error.code).toBe("CAPABILITY_SCOPE_DENIED");
    expect(scopeBody.error.missingScopes).toEqual(["mcp:deploy"]);
  });

  it("supports full CRUD + HITL lifecycle: 201 create, 200 idempotent replay, 409 conflict, HITL PATCH transitions, 409 stale lock, IDOR 404, 200 DELETE, 404 resurrection blocked, immutable ledger, CloudEvents 1.0, SSE", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);

    const payload = {
      toolName: "resume.publish_version",
      serverId: "mcp-career-core",
      mutating: true,
      riskLevel: "high" as const,
      requiredScopes: ["mcp:resume:write"],
      toolSchema: {
        schemaVersion: "1.0.0",
        additionalProperties: false,
        properties: {
          resumeId: { type: "string" as const, required: true, minLength: 3, maxLength: 64 },
          dryRun: { type: "boolean" as const, required: false },
        },
      },
      toolArguments: {
        resumeId: "res-001",
        dryRun: false,
      },
    };

    const c1 = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f12-1",
          "x-capability-scope": "mcp:resume:write,mcp:audit",
          ...authA,
        },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      version: number;
      status: string;
      approvalStatus: string;
      result: {
        contractId: string;
        proxyOverheadMs: number;
        proxyOverheadBudgetMs: number;
        withinProxyOverheadBudget: boolean;
      };
      event: { specversion: string; type: string };
    };
    expect(created.status).toBe("PENDING_APPROVAL");
    expect(created.approvalStatus).toBe("PENDING_APPROVAL");
    expect(created.result.contractId).toBe(F12_CONTRACT_ID);
    expect(created.result.proxyOverheadBudgetMs).toBe(F12_PROXY_OVERHEAD_BUDGET_MS);
    expect(created.result.proxyOverheadMs).toBeLessThan(F12_PROXY_OVERHEAD_BUDGET_MS);
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F12_EVENT_TYPE);

    const replay = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f12-1",
          "x-capability-scope": "mcp:resume:write,mcp:audit",
          ...authA,
        },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f12-1",
          "x-capability-scope": "mcp:resume:write,mcp:audit",
          ...authA,
        },
        body: JSON.stringify({ ...payload, toolArguments: { resumeId: "res-999", dryRun: true } }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF12Get(
      new Request(`https://app.test/api/v2/prod/mcp-gateway/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    const patchApprove = await handleF12Patch(
      new Request(`https://app.test/api/v2/prod/mcp-gateway/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({
          expectedVersion: 1,
          approvalStatus: "APPROVED",
          approvalReason: "Reviewed by hiring ops lead",
        }),
      }),
      created.id,
      deps,
    );
    expect(patchApprove.status).toBe(200);
    const approvedBody = (await patchApprove.json()) as {
      version: number;
      status: string;
      approvalStatus: string;
    };
    expect(approvedBody.version).toBe(2);
    expect(approvedBody.approvalStatus).toBe("APPROVED");
    expect(approvedBody.status).toBe("COMPLETED");

    const patchInvalidTransition = await handleF12Patch(
      new Request(`https://app.test/api/v2/prod/mcp-gateway/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 2, approvalStatus: "DENIED" }),
      }),
      created.id,
      deps,
    );
    expect(patchInvalidTransition.status).toBe(409);

    const patchStale = await handleF12Patch(
      new Request(`https://app.test/api/v2/prod/mcp-gateway/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, approvalReason: "Stale write" }),
      }),
      created.id,
      deps,
    );
    expect(patchStale.status).toBe(409);

    const streamRes = await handleF12Stream(
      new Request(`https://app.test/api/v2/prod/mcp-gateway/${created.id}/stream`, { headers: authA }),
      created.id,
      deps,
    );
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toContain(F12_EVENT_TYPE);

    const delRes = await handleF12Delete(
      new Request(`https://app.test/api/v2/prod/mcp-gateway/${created.id}`, { method: "DELETE", headers: authA }),
      created.id,
      deps,
    );
    expect(delRes.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F12_FEATURE_CODE)).toBe(1);

    const resurrect = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f12-1",
          "x-capability-scope": "mcp:resume:write,mcp:audit",
          ...authA,
        },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limiting and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);
    const first = await handleF12Create(
      new Request("https://app.test/api/v2/prod/mcp-gateway", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-capability-scope": "mcp:read",
          ...auth,
        },
        body: JSON.stringify({
          toolName: "mcp.catalog.list",
          requiredScopes: ["mcp:read"],
          simulateDegraded: true,
        }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      degradedFallbackUsed: boolean;
      latencyMs: number;
      status: string;
    };
    expect(firstBody.degradedFallbackUsed).toBe(true);
    expect(firstBody.status).toBe("DEGRADED_COMPLETED");
    expect(firstBody.latencyMs).toBeLessThan(500);

    const limited = await handleF12List(
      new Request("https://app.test/api/v2/prod/mcp-gateway", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});
