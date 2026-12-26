import { describe, expect, it } from "vitest";

import {
  authenticateAndAuthorize,
  hashApiKey,
  signProdBearerToken,
  type ProdAuthDeps,
} from "@/lib/auth/prod-guard";

const TEST_SIGNING_KEY = new Uint8Array(32).fill(42);
const FIXED_NOW = new Date("2026-12-18T12:00:00.000Z");

function makeDeps(overrides: Partial<ProdAuthDeps> = {}): ProdAuthDeps {
  const validRawKey = "ih2_live_valid_secret_key_001";
  const validHash = hashApiKey(validRawKey);

  return {
    findApiKeyByHash: async (lookupHash) => {
      if (lookupHash === validHash) {
        return {
          id: "key_1",
          tenantId: "tenant-alpha",
          actorId: "actor-1",
          roles: ["member", "coach"],
          revokedAt: null,
          expiresAt: new Date("2027-01-01T00:00:00.000Z"),
        };
      }
      if (lookupHash === hashApiKey("ih2_revoked")) {
        return {
          id: "key_2",
          tenantId: "tenant-alpha",
          actorId: "actor-2",
          roles: ["admin"],
          revokedAt: new Date("2026-12-01T00:00:00.000Z"),
          expiresAt: null,
        };
      }
      if (lookupHash === hashApiKey("ih2_empty_roles")) {
        return {
          id: "key_3",
          tenantId: "tenant-alpha",
          actorId: "actor-3",
          roles: [],
          revokedAt: null,
          expiresAt: null,
        };
      }
      return null;
    },
    findSessionMembership: async (actorId, requestedTenantId) => {
      if (requestedTenantId && requestedTenantId !== "tenant-alpha") return null;
      return {
        tenantId: "tenant-alpha",
        actorId,
        roles: ["owner", "admin"],
        status: "active",
      };
    },
    getSessionFn: async () => null,
    getBearerSigningKey: () => TEST_SIGNING_KEY,
    now: () => FIXED_NOW,
    ...overrides,
  };
}

describe("prod-guard fail-closed auth, tenant isolation & RBAC", () => {
  it("returns 401 UNAUTHENTICATED with Cache-Control: no-store when no credentials are supplied", async () => {
    const req = new Request("https://app.example.com/api/v2/prod/resume-tailoring");
    const res = await authenticateAndAuthorize(req, {
      requiredRoles: ["member"],
      deps: makeDeps(),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.response.status).toBe(401);
      expect(res.response.headers.get("cache-control")).toBe("no-store");
      const body = (await res.response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("UNAUTHENTICATED");
    }
  });

  it("rejects spoofed-only identity and role headers with 401 UNAUTHENTICATED", async () => {
    const req = new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
      headers: {
        "x-tenant-id": "tenant-alpha",
        "x-actor-id": "attacker",
        "x-actor-roles": "owner,admin",
        "x-actor-permissions": "*",
      },
    });
    const res = await authenticateAndAuthorize(req, {
      requiredRoles: ["owner"],
      deps: makeDeps(),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.response.status).toBe(401);
      const body = (await res.response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("UNAUTHENTICATED");
      expect(body.error.message).toContain("Unverified identity headers");
    }
  });

  it("authenticates a valid DB-backed SHA-256 API key and returns principal", async () => {
    const req = new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
      headers: { "x-api-key": "ih2_live_valid_secret_key_001" },
    });
    const res = await authenticateAndAuthorize(req, {
      requiredRoles: ["member"],
      deps: makeDeps(),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.principal).toEqual({
        tenantId: "tenant-alpha",
        actorId: "actor-1",
        roles: ["member", "coach"],
        authMethod: "api_key",
      });
    }
  });

  it("rejects revoked API keys with 401 and empty-role principals with 403 FORBIDDEN_ROLE", async () => {
    const revokedReq = new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
      headers: { "x-api-key": "ih2_revoked" },
    });
    const revokedRes = await authenticateAndAuthorize(revokedReq, {
      requiredRoles: ["admin"],
      deps: makeDeps(),
    });
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) expect(revokedRes.response.status).toBe(401);

    const emptyRolesReq = new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
      headers: { "x-api-key": "ih2_empty_roles" },
    });
    const emptyRolesRes = await authenticateAndAuthorize(emptyRolesReq, {
      requiredRoles: ["member"],
      deps: makeDeps(),
    });
    expect(emptyRolesRes.ok).toBe(false);
    if (!emptyRolesRes.ok) {
      expect(emptyRolesRes.response.status).toBe(403);
      const body = (await emptyRolesRes.response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FORBIDDEN_ROLE");
    }
  });

  it("enforces 403 TENANT_HEADER_MISMATCH and 403 TENANT_MISMATCH on cross-tenant access", async () => {
    const mismatchHeaderReq = new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
      headers: {
        "x-api-key": "ih2_live_valid_secret_key_001",
        "x-tenant-id": "tenant-beta",
      },
    });
    const r1 = await authenticateAndAuthorize(mismatchHeaderReq, {
      requiredRoles: ["member"],
      deps: makeDeps(),
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.response.status).toBe(403);
      const body = (await r1.response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("TENANT_HEADER_MISMATCH");
    }

    const mismatchTargetReq = new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
      headers: { "x-api-key": "ih2_live_valid_secret_key_001" },
    });
    const r2 = await authenticateAndAuthorize(mismatchTargetReq, {
      requiredRoles: ["member"],
      targetTenantId: "tenant-beta",
      deps: makeDeps(),
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.response.status).toBe(403);
      const body = (await r2.response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("TENANT_MISMATCH");
    }
  });

  it("verifies HMAC-SHA256 Bearer tokens and rejects tampered or expired tokens", async () => {
    const validToken = signProdBearerToken(
      {
        tenantId: "tenant-alpha",
        actorId: "bearer-user",
        roles: ["admin"],
        exp: Math.floor(FIXED_NOW.getTime() / 1000) + 600,
      },
      TEST_SIGNING_KEY,
    );
    const okRes = await authenticateAndAuthorize(
      new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
        headers: { authorization: `Bearer ${validToken}` },
      }),
      { requiredRoles: ["admin"], deps: makeDeps() },
    );
    expect(okRes.ok).toBe(true);

    const tamperedRes = await authenticateAndAuthorize(
      new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
        headers: { authorization: `Bearer ${validToken}tampered` },
      }),
      { requiredRoles: ["admin"], deps: makeDeps() },
    );
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) expect(tamperedRes.response.status).toBe(401);

    const expiredToken = signProdBearerToken(
      {
        tenantId: "tenant-alpha",
        actorId: "bearer-user",
        roles: ["admin"],
        exp: Math.floor(FIXED_NOW.getTime() / 1000) - 10,
      },
      TEST_SIGNING_KEY,
    );
    const expRes = await authenticateAndAuthorize(
      new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
        headers: { authorization: `Bearer ${expiredToken}` },
      }),
      { requiredRoles: ["admin"], deps: makeDeps() },
    );
    expect(expRes.ok).toBe(false);
    if (!expRes.ok) expect(expRes.response.status).toBe(401);
  });

  it("authenticates real JWE session cookie via active DB tenant membership and enforces role tier", async () => {
    const deps = makeDeps({
      getSessionFn: async () => ({
        persistent: false,
        issuedAt: FIXED_NOW,
        expiresAt: new Date("2026-12-19T12:00:00.000Z"),
      }),
    });
    const req = new Request("https://app.example.com/api/v2/prod/resume-tailoring");
    const res = await authenticateAndAuthorize(req, {
      requiredRoles: ["owner"],
      deps,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.principal.authMethod).toBe("session");
      expect(res.principal.tenantId).toBe("tenant-alpha");
    }

    const deniedRole = await authenticateAndAuthorize(
      new Request("https://app.example.com/api/v2/prod/resume-tailoring", {
        headers: { "x-api-key": "ih2_live_valid_secret_key_001" },
      }),
      { requiredRoles: ["owner"], deps: makeDeps() },
    );
    expect(deniedRole.ok).toBe(false);
    if (!deniedRole.ok) {
      expect(deniedRole.response.status).toBe(403);
      const body = (await deniedRole.response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FORBIDDEN_ROLE");
    }
  });
});

describe("credential isolation", () => {
  for (const headers of [
    { authorization: "Basic invalid" }, { "x-api-key": "" },
    { "x-api-key": "ih2_live_valid_secret_key_001", authorization: "Bearer ignored" },
  ] as Record<string, string>[]) {
    it("never falls through to a cookie for " + Object.keys(headers).join(" + "), async () => {
      const result = await authenticateAndAuthorize(new Request("https://app.test", { headers }), {
        requiredRoles: ["owner"], deps: makeDeps({ getSessionFn: async () => { throw Error("cookie fallback"); } }),
      });
      expect(!result.ok && result.response.status).toBe(401);
    });
  }
  it("honors removal of privileges after a bearer was issued", async () => {
    const token = signProdBearerToken({
      tenantId: "tenant-alpha", actorId: "actor", roles: ["owner"], exp: FIXED_NOW.getTime() / 1000 + 60,
    }, TEST_SIGNING_KEY);
    const result = await authenticateAndAuthorize(new Request("https://app.test", {
      headers: { authorization: "Bearer " + token },
    }), { requiredRoles: ["owner"], deps: makeDeps({ findSessionMembership: async () => null }) });
    expect(!result.ok && result.response.status).toBe(403);
  });
  it("checks the supplied tenant only after resolving the session", async () => {
    const result = await authenticateAndAuthorize(new Request("https://app.test", {
      headers: { "x-tenant-id": "foreign" },
    }), {
      requiredRoles: ["owner"], deps: makeDeps({
        getSessionFn: async () => ({ persistent: false, issuedAt: FIXED_NOW, expiresAt: new Date(FIXED_NOW.getTime() + 1000) }),
        findSessionMembership: async (actorId, tenant) => {
          expect(tenant).toBeUndefined();
          return { actorId, tenantId: "home", status: "active", roles: ["owner"] };
        },
      }),
    });
    expect(!result.ok && result.response.status).toBe(403);
  });
});
