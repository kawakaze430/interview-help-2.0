import "server-only";

import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";

import type { Prisma } from "@/generated/prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  authenticateAndAuthorize,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import {
  buildCloudEvent,
  canonicalJson,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  measureLatencyMs,
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type I18nOverrideBundleRow,
  PrismaI18nOverrideBundleRepository,
} from "@/lib/prod/batch07-repositories";

export const F33_FEATURE_CODE = "R06-F33";
export const F33_EVENT_TYPE =
  "com.vitatalent.r06.full_i18n_rtl_regional_compliance_pack.v1";
export const F33_EVENT_SOURCE = "/api/v2/prod/i18n-rtl-pack";
export const F33_MAX_GZIP_BYTES = 15_360;
const F33_GENESIS_CHECKSUM = "0".repeat(64);
const F33_DEGRADED_SLA_MS = 500;
const RTL_PRIMARY_LANGS = new Set(["ar", "he", "fa", "ur"]);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const RegionalProfileSchema = z.enum([
  "STANDARD",
  "GDPR",
  "DPDP",
  "CCPA",
  "LGPD",
]);

export const CreateI18nPackSchema = z.object({
  localeCode: z
    .string()
    .trim()
    .min(2)
    .max(35)
    .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "localeCode must be a valid BCP-47 tag"),
  namespace: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9._-]+$/i, "namespace must contain only alphanumeric, dot, underscore, or dash")
    .default("core"),
  regionalProfile: RegionalProfileSchema.default("STANDARD"),
  currencyCode: z
    .string()
    .trim()
    .length(3)
    .regex(/^[A-Z]{3}$/, "currencyCode must be a 3-letter ISO-4217 code")
    .default("USD"),
  messages: z
    .record(z.string().trim().min(1).max(128), z.string().min(1).max(2000))
    .refine((m) => Object.keys(m).length >= 1, {
      message: "messages catalog must contain at least one entry",
    }),
  fallbackLocale: z
    .string()
    .trim()
    .min(2)
    .max(35)
    .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
    .default("en-US"),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchI18nPackSchema = z.object({
  expectedVersion: z.number().int().min(1),
  regionalProfile: RegionalProfileSchema.optional(),
  currencyCode: z
    .string()
    .trim()
    .length(3)
    .regex(/^[A-Z]{3}$/)
    .optional(),
  messages: z
    .record(z.string().trim().min(1).max(128), z.string().min(1).max(2000))
    .refine((m) => Object.keys(m).length >= 1, {
      message: "messages catalog must contain at least one entry",
    })
    .optional(),
  status: z.enum(["COMPILED", "PUBLISHED", "DEGRADED_FALLBACK", "OVERSIZE_REVIEW"]).optional(),
});

export type CreateI18nPackInput = z.infer<typeof CreateI18nPackSchema>;
export type RegionalProfile = z.infer<typeof RegionalProfileSchema>;

export interface IcuAnalysisResult {
  readonly key: string;
  readonly balanced: boolean;
  readonly maxDepth: number;
  readonly placeholders: readonly string[];
  readonly error?: string;
}

export interface CompiledI18nBundleResult {
  readonly localeCode: string;
  readonly primaryLanguage: string;
  readonly direction: "rtl" | "ltr";
  readonly namespace: string;
  readonly regionalProfile: RegionalProfile;
  readonly currencyCode: string;
  readonly fallbackLocale: string;
  readonly messageCount: number;
  readonly extractedPlaceholders: readonly string[];
  readonly icuBalanced: boolean;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly maxGzipBytes: number;
  readonly gzipSlaMet: boolean;
  readonly bundleDigestSha256: string;
  readonly complianceFlags: readonly string[];
  readonly compileLatencyMs: number;
  readonly degradedFallbackUsed: boolean;
  readonly degradedSlaMet: boolean;
}

export interface F33HandlerDeps {
  readonly repo?: FeatureStateRepository<
    I18nOverrideBundleRow,
    { readonly localeCode: string; readonly gzipBytes: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Extracts primary BCP-47 language subtag and detects script direction.
 * `ar`, `he`, `fa`, `ur` -> `"rtl"`; all other locales -> `"ltr"`.
 */
export function detectTextDirection(localeCode: string): "rtl" | "ltr" {
  const primary = localeCode.trim().toLowerCase().split("-")[0] ?? "";
  return RTL_PRIMARY_LANGS.has(primary) ? "rtl" : "ltr";
}

/**
 * Analyzes an ICU message string for brace balance and extracts top-level
 * placeholder variable names (e.g. `{name}`, `{count, plural, ...}`).
 */
export function analyzeIcuMessage(key: string, message: string): IcuAnalysisResult {
  let depth = 0;
  let maxDepth = 0;
  let inSingleQuote = false;
  const placeholders = new Set<string>();
  let tokenStart = -1;

  for (let i = 0; i < message.length; i += 1) {
    const ch = message[i];
    if (ch === "'") {
      if (message[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) continue;

    if (ch === "{") {
      if (depth === 0) {
        tokenStart = i + 1;
      }
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === "}") {
      if (depth === 0) {
        return {
          key,
          balanced: false,
          maxDepth,
          placeholders: Array.from(placeholders).sort(),
          error: `Unmatched closing brace at index ${i}`,
        };
      }
      if (depth === 1 && tokenStart >= 0) {
        const inner = message.slice(tokenStart, i);
        const name = inner.split(",")[0]?.trim() ?? "";
        if (name.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          placeholders.add(name);
        }
        tokenStart = -1;
      }
      depth -= 1;
    }
  }

  if (depth !== 0) {
    return {
      key,
      balanced: false,
      maxDepth,
      placeholders: Array.from(placeholders).sort(),
      error: `Unclosed ICU placeholder brace (remaining depth ${depth})`,
    };
  }

  return {
    key,
    balanced: true,
    maxDepth,
    placeholders: Array.from(placeholders).sort(),
  };
}

function getComplianceFlags(
  profile: RegionalProfile,
  direction: "rtl" | "ltr",
  degraded: boolean,
): readonly string[] {
  const flags: string[] = [];
  if (direction === "rtl") flags.push("BIDI_LAYOUT_REQUIRED");
  switch (profile) {
    case "GDPR":
      flags.push("EU_DATA_MINIMIZATION", "COOKIE_CONSENT_REQUIRED");
      break;
    case "DPDP":
      flags.push("INDIA_NOTICE_LOCALIZED", "CONSENT_MANAGER_READY");
      break;
    case "CCPA":
      flags.push("DO_NOT_SELL_LINK_REQUIRED");
      break;
    case "LGPD":
      flags.push("BR_PORTUGUESE_DISCLOSURE_READY");
      break;
    case "STANDARD":
      flags.push("BASELINE_I18N_COMPLIANT");
      break;
  }
  if (degraded) flags.push("FALLBACK_CATALOG_SERVED");
  return flags;
}

/**
 * Compiles an ICU message catalog into a deterministic canonical bundle,
 * validates ICU placeholder balance, computes real gzip size (`node:zlib` `gzipSync`),
 * enforces the `< 15360` byte SLA check, and calculates SHA-256 integrity digest.
 */
export function compileI18nBundle(
  input: CreateI18nPackInput,
  degraded: boolean,
): {
  readonly ok: true;
  readonly result: CompiledI18nBundleResult;
} | {
  readonly ok: false;
  readonly errors: readonly IcuAnalysisResult[];
} {
  const startMs = performance.now();
  const keys = Object.keys(input.messages).sort();
  const errors: IcuAnalysisResult[] = [];
  const allPlaceholders = new Set<string>();

  for (const key of keys) {
    const analysis = analyzeIcuMessage(key, input.messages[key] ?? "");
    if (!analysis.balanced) {
      errors.push(analysis);
    }
    for (const p of analysis.placeholders) {
      allPlaceholders.add(p);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const effectiveLocale = degraded ? input.fallbackLocale : input.localeCode;
  const primaryLanguage = effectiveLocale.trim().toLowerCase().split("-")[0] ?? "";
  const direction = detectTextDirection(effectiveLocale);

  const canonicalMessages: Record<string, string> = {};
  for (const key of keys) {
    canonicalMessages[key] = input.messages[key] ?? "";
  }

  const bundleDocument = {
    locale: effectiveLocale,
    namespace: input.namespace,
    direction,
    regionalProfile: input.regionalProfile,
    currencyCode: input.currencyCode,
    messages: canonicalMessages,
  };

  const canonicalBundle = canonicalJson(bundleDocument);
  const rawBuffer = Buffer.from(canonicalBundle, "utf8");
  const gzippedBuffer = gzipSync(rawBuffer);
  const bundleDigestSha256 = sha256Hex(canonicalBundle);
  const compileLatencyMs = measureLatencyMs(startMs);

  return {
    ok: true,
    result: {
      localeCode: effectiveLocale,
      primaryLanguage,
      direction,
      namespace: input.namespace,
      regionalProfile: input.regionalProfile,
      currencyCode: input.currencyCode,
      fallbackLocale: input.fallbackLocale,
      messageCount: keys.length,
      extractedPlaceholders: Array.from(allPlaceholders).sort(),
      icuBalanced: true,
      rawBytes: rawBuffer.byteLength,
      gzipBytes: gzippedBuffer.byteLength,
      maxGzipBytes: F33_MAX_GZIP_BYTES,
      gzipSlaMet: gzippedBuffer.byteLength < F33_MAX_GZIP_BYTES,
      bundleDigestSha256,
      complianceFlags: getComplianceFlags(input.regionalProfile, direction, degraded),
      compileLatencyMs,
      degradedFallbackUsed: degraded,
      degradedSlaMet: compileLatencyMs < F33_DEGRADED_SLA_MS,
    },
  };
}

function getRepo(deps?: F33HandlerDeps) {
  return deps?.repo ?? new PrismaI18nOverrideBundleRepository();
}

function getLedger(deps?: F33HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F33HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: I18nOverrideBundleRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    localeCode: row.localeCode,
    gzipBytes: row.gzipBytes,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF33List(
  request: Request,
  deps?: F33HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } },
      429,
    );
  }

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F33_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F33_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF33Create(
  request: Request,
  deps?: F33HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Tenant rate limit exceeded for i18n bundle compilation",
        },
      },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = CreateI18nPackSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid i18n RTL compliance pack payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  if (parsed.data.targetTenantId && parsed.data.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Cross-tenant resource access denied" } },
      404,
    );
  }

  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() ||
    request.headers.get("x-idempotency-key")?.trim() ||
    randomUUID();
  const payloadHash = computePayloadHash(parsed.data);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        { error: { code: "NOT_FOUND", message: "Deleted i18n bundle cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already used with a different payload",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(
      F33_EVENT_TYPE,
      F33_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: measureLatencyMs(startMs),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = parsed.data.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  if (parsed.data.simulateDegraded) {
    resilience.recordFailure(auth.principal.tenantId);
  } else {
    resilience.recordSuccess(auth.principal.tenantId);
  }

  const compiled = compileI18nBundle(parsed.data, degraded);
  if (!compiled.ok) {
    return jsonNoStore(
      {
        error: {
          code: "ICU_PLACEHOLDER_IMBALANCE",
          message: "One or more ICU message entries have unbalanced placeholders",
          details: compiled.errors,
        },
      },
      400,
    );
  }

  const status = degraded
    ? "DEGRADED_FALLBACK"
    : compiled.result.gzipSlaMet
      ? "COMPILED"
      : "OVERSIZE_REVIEW";
  const auditChecksum = computeChainedAuditChecksum(
    F33_GENESIS_CHECKSUM,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps?.hmacKey,
  );

  const created = await repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    localeCode: compiled.result.localeCode,
    gzipBytes: compiled.result.gzipBytes,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: compiled.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F33_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: compiled.result.messageCount,
  });

  const event = buildCloudEvent(
    F33_EVENT_TYPE,
    F33_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );
  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      event,
      latencyMs: measureLatencyMs(startMs),
    },
    201,
  );
}

export async function handleF33Get(
  request: Request,
  id: string,
  deps?: F33HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "i18n override bundle not found" } },
      404,
    );
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF33Patch(
  request: Request,
  id: string,
  deps?: F33HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = PatchI18nPackSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid i18n RTL compliance pack patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "i18n override bundle not found" } },
      404,
    );
  }
  if (existing.version !== parsed.data.expectedVersion) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: `Expected version ${parsed.data.expectedVersion} does not match current version ${existing.version}`,
        },
      },
      409,
    );
  }

  const prevPayload = existing.payloadJson as CreateI18nPackInput;
  const mergedPayload: CreateI18nPackInput = {
    ...prevPayload,
    ...(parsed.data.regionalProfile !== undefined
      ? { regionalProfile: parsed.data.regionalProfile }
      : {}),
    ...(parsed.data.currencyCode !== undefined ? { currencyCode: parsed.data.currencyCode } : {}),
    ...(parsed.data.messages !== undefined ? { messages: parsed.data.messages } : {}),
  };

  const recompiled = compileI18nBundle(mergedPayload, existing.degradedFallbackUsed);
  if (!recompiled.ok) {
    return jsonNoStore(
      {
        error: {
          code: "ICU_PLACEHOLDER_IMBALANCE",
          message: "Updated ICU messages contain unbalanced placeholders",
          details: recompiled.errors,
        },
      },
      400,
    );
  }

  const nextStatus =
    parsed.data.status ??
    (existing.degradedFallbackUsed
      ? "DEGRADED_FALLBACK"
      : recompiled.result.gzipSlaMet
        ? existing.status
        : "OVERSIZE_REVIEW");
  const nextHash = computePayloadHash(mergedPayload);
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    nextHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: nextHash,
    localeCode: recompiled.result.localeCode,
    gzipBytes: recompiled.result.gzipBytes,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: recompiled.result as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(
    F33_EVENT_TYPE,
    F33_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF33Delete(
  request: Request,
  id: string,
  deps?: F33HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "i18n override bundle not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF33Stream(
  request: Request,
  id: string,
  deps?: F33HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "i18n override bundle not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F33_EVENT_TYPE, F33_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
