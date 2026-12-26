import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { getSession, type Session } from "@/lib/auth/session";
import { deriveKey } from "@/lib/keys";
import { prisma } from "@/lib/prisma";

export type ProdRole = "owner" | "admin" | "coach" | "member" | "viewer";

export interface AuthenticatedPrincipal {
  readonly tenantId: string;
  readonly actorId: string;
  readonly roles: readonly ProdRole[];
  readonly authMethod: "api_key" | "bearer_hmac" | "session";
}

export interface ApiKeyRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly roles: unknown;
  readonly revokedAt: Date | null;
  readonly expiresAt: Date | null;
}

export interface TenantMembershipRecord {
  readonly tenantId: string;
  readonly actorId: string;
  readonly roles: unknown;
  readonly status: string;
}

export interface ProdAuthDeps {
  readonly findApiKeyByHash: (lookupHash: string) => Promise<ApiKeyRecord | null>;
  readonly findSessionMembership: (
    actorId: string,
    requestedTenantId?: string,
  ) => Promise<TenantMembershipRecord | null>;
  readonly getSessionFn: () => Promise<Session | null>;
  readonly getBearerSigningKey: () => Uint8Array;
  readonly now?: () => Date;
}

export interface GuardOptions {
  readonly requiredRoles: readonly ProdRole[];
  readonly targetTenantId?: string;
  readonly deps?: Partial<ProdAuthDeps>;
}

export type GuardResult =
  | { readonly ok: true; readonly principal: AuthenticatedPrincipal }
  | { readonly ok: false; readonly response: NextResponse };

const VALID_ROLES = new Set<ProdRole>(["owner", "admin", "coach", "member", "viewer"]);

const SPOOFABLE_HEADERS = [
  "x-actor-id",
  "x-actor-roles",
  "x-actor-permissions",
  "x-roles",
] as const;

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

function parseRoles(raw: unknown): ProdRole[] {
  if (!Array.isArray(raw)) return [];
  const roles: ProdRole[] = [];
  for (const item of raw) {
    if (typeof item === "string" && VALID_ROLES.has(item as ProdRole)) {
      roles.push(item as ProdRole);
    }
  }
  return roles;
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Signs a compact HMAC-SHA256 Bearer token: `<base64url(payload)>.<hex(hmac)>`.
 * Keyed exclusively from `deriveKey("prod-bearer")` (backed by validated `env.DOSSIER_SECRET`).
 */
export function signProdBearerToken(
  payload: {
    tenantId: string;
    actorId: string;
    roles: readonly ProdRole[];
    exp: number;
  },
  signingKey: Uint8Array = deriveKey("prod-bearer"),
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", signingKey).update(encoded, "utf8").digest("hex");
  return `${encoded}.${sig}`;
}

export function verifyProdBearerToken(
  token: string,
  signingKey: Uint8Array,
  now: Date,
): AuthenticatedPrincipal | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!encoded || !sig) return null;

  const expectedSig = createHmac("sha256", signingKey).update(encoded, "utf8").digest("hex");
  if (!safeEqualHex(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (
      typeof parsed.tenantId !== "string" ||
      parsed.tenantId.trim().length === 0 ||
      typeof parsed.actorId !== "string" ||
      parsed.actorId.trim().length === 0 ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp * 1000 <= now.getTime()) return null;
    const roles = parseRoles(parsed.roles);
    return {
      tenantId: parsed.tenantId.trim(),
      actorId: parsed.actorId.trim(),
      roles,
      authMethod: "bearer_hmac",
    };
  } catch {
    return null;
  }
}

function authError(status: 401 | 403, code: string, message: string): NextResponse {
  return NextResponse.json(
    { error: { code, message } },
    {
      status,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

// A credential grants at most the permissions retained by its active member.
function effectiveRoles(grants: unknown, member: TenantMembershipRecord | null): ProdRole[] {
  if (!member || member.status !== "active") return [];
  const allowed = parseRoles(member.roles);
  return parseRoles(grants).filter(role => allowed.includes(role));
}

const DEFAULT_DEPS: ProdAuthDeps = {
  findApiKeyByHash: async (lookupHash) => {
    const record = await prisma.prodApiKey.findUnique({
      where: { lookupHash },
      select: {
        id: true,
        tenantId: true,
        actorId: true,
        roles: true,
        revokedAt: true,
        expiresAt: true,
      },
    });
    if (!record) return null;
    const member = await DEFAULT_DEPS.findSessionMembership(record.actorId, record.tenantId);
    return { ...record, roles: effectiveRoles(record.roles, member) };
  },
  findSessionMembership: async (actorId, requestedTenantId) => {
    const records = await prisma.prodTenantMembership.findMany({
      take: 2,
      where: {
        actorId,
        status: "active",
        ...(requestedTenantId ? { tenantId: requestedTenantId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: {
        tenantId: true,
        actorId: true,
        roles: true,
        status: true,
      },
    });
    return records.length === 1 ? records[0] : null;
  },
  getSessionFn: () => getSession(),
  getBearerSigningKey: () => deriveKey("prod-bearer"),
  now: () => new Date(),
};

/**
 * Centralized fail-closed server-side authentication, tenant isolation, and RBAC guard.
 *
 * - Accepts ONLY:
 *   1. Real DB-backed API Key (`x-api-key` -> SHA-256 lookup in `ProdApiKey`)
 *   2. Cryptographically verified HMAC-SHA256 Bearer token (`Authorization: Bearer <token>`)
 *   3. Real encrypted JWE session cookie (`getSession()` + active `ProdTenantMembership`)
 * - NEVER trusts spoofable raw headers (`x-actor-id`, `x-actor-roles`, `x-actor-permissions`,
 *   or unauthenticated `x-tenant-id`).
 * - Rejects cross-tenant requests (`x-tenant-id` mismatch or `targetTenantId` mismatch) with 403.
 * - Rejects empty roles or insufficient roles with 403 `FORBIDDEN_ROLE`.
 */
export async function authenticateAndAuthorize(
  request: Request,
  options: GuardOptions,
): Promise<GuardResult> {
  const deps: ProdAuthDeps = {
    ...DEFAULT_DEPS,
    ...(options.deps?.findApiKeyByHash ? { findApiKeyByHash: options.deps.findApiKeyByHash } : {}),
    ...(options.deps?.findSessionMembership
      ? { findSessionMembership: options.deps.findSessionMembership }
      : {}),
    ...(options.deps?.getSessionFn ? { getSessionFn: options.deps.getSessionFn } : {}),
    ...(options.deps?.getBearerSigningKey
      ? { getBearerSigningKey: options.deps.getBearerSigningKey }
      : {}),
    ...(options.deps?.now ? { now: options.deps.now } : {}),
  };

  const now = (deps.now ?? (() => new Date()))();
  const apiKeyHeader = request.headers.get("x-api-key")?.trim() ?? "";
  const authHeader = request.headers.get("authorization")?.trim() ?? "";
  const claimedTenantHeader = request.headers.get("x-tenant-id")?.trim() ?? "";

  let principal: AuthenticatedPrincipal | null = null;

  const hasKey = request.headers.has("x-api-key");
  const hasAuth = request.headers.has("authorization");
  if ((hasKey && (!apiKeyHeader || hasAuth || apiKeyHeader.includes(",") || apiKeyHeader.length > 512)) ||
      (hasAuth && (!/^bearer [^,\s]+$/i.test(authHeader) || authHeader.length > 4096))) {
    return { ok: false, response: authError(401, "UNAUTHENTICATED", "Supply one valid credential.") };
  }
  if (apiKeyHeader.length > 0) {
    const lookupHash = hashApiKey(apiKeyHeader);
    const keyRecord = await deps.findApiKeyByHash(lookupHash);
    if (
      !keyRecord ||
      keyRecord.revokedAt !== null ||
      (keyRecord.expiresAt !== null && keyRecord.expiresAt.getTime() <= now.getTime())
    ) {
      return {
        ok: false,
        response: authError(401, "UNAUTHENTICATED", "Invalid, revoked, or expired API key."),
      };
    }
    principal = {
      tenantId: keyRecord.tenantId,
      actorId: keyRecord.actorId,
      roles: parseRoles(keyRecord.roles),
      authMethod: "api_key",
    };
  } else if (authHeader.toLowerCase().startsWith("bearer ")) {
    const rawToken = authHeader.slice(7).trim();
    const verified = verifyProdBearerToken(rawToken, deps.getBearerSigningKey(), now);
    if (!verified) {
      return {
        ok: false,
        response: authError(401, "UNAUTHENTICATED", "Invalid or expired Bearer token."),
      };
    }
    const member = await deps.findSessionMembership(verified.actorId, verified.tenantId);
    principal = { ...verified, roles: effectiveRoles(verified.roles, member) };
  } else {
    const session = await deps.getSessionFn();
    if (!session) {
      const hasSpoofedOnly =
        claimedTenantHeader.length > 0 ||
        SPOOFABLE_HEADERS.some((h) => (request.headers.get(h)?.trim().length ?? 0) > 0);
      return {
        ok: false,
        response: authError(
          401,
          "UNAUTHENTICATED",
          hasSpoofedOnly
            ? "Unverified identity headers are not accepted; valid credentials required."
            : "Authentication required.",
        ),
      };
    }
    // The single-owner session has no tenant selector. Refuse ambiguous memberships.
    const membership = await deps.findSessionMembership("session-owner");
    if (!membership || membership.status !== "active") {
      return {
        ok: false,
        response: authError(
          403,
          "FORBIDDEN_ROLE",
          "Authenticated session has no active tenant membership.",
        ),
      };
    }
    principal = {
      tenantId: membership.tenantId,
      actorId: membership.actorId,
      roles: parseRoles(membership.roles),
      authMethod: "session",
    };
  }

  if (claimedTenantHeader.length > 0 && claimedTenantHeader !== principal.tenantId) {
    return {
      ok: false,
      response: authError(
        403,
        "TENANT_HEADER_MISMATCH",
        "Requested x-tenant-id header does not match authenticated tenant.",
      ),
    };
  }

  if (options.targetTenantId && options.targetTenantId !== principal.tenantId) {
    return {
      ok: false,
      response: authError(
        403,
        "TENANT_MISMATCH",
        "Cross-tenant resource access is forbidden.",
      ),
    };
  }

  if (principal.roles.length === 0) {
    return {
      ok: false,
      response: authError(403, "FORBIDDEN_ROLE", "Principal has no assigned roles."),
    };
  }

  const allowed = options.requiredRoles.some((required) => principal.roles.includes(required));
  if (!allowed) {
    return {
      ok: false,
      response: authError(
        403,
        "FORBIDDEN_ROLE",
        `Requires one of roles: ${options.requiredRoles.join(", ")}.`,
      ),
    };
  }

  return { ok: true, principal };
}
