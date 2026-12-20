import "server-only";

import { randomUUID } from "node:crypto";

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
  type CodeGrillSessionRow,
  PrismaCodeGrillSessionRepository,
} from "@/lib/prod/batch13-repositories";

export const F63_FEATURE_CODE = "R06-F63";
export const F63_EVENT_TYPE = "com.vitatalent.r06.grill_me_on_my_code_github_mode.v1";
export const F63_EVENT_SOURCE = "/api/v2/prod/code-grill";
export const F63_QUESTION_COUNT = 15;
const F63_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const CodeModuleSchema = z.object({
  filePath: z.string().trim().min(1).max(240),
  symbols: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
  lineCount: z.number().int().min(1).max(100_000),
  complexity: z.number().min(1).max(1_000),
});

export const CreateCodeGrillSchema = z.object({
  repoName: z.string().trim().min(2).max(160),
  primaryLanguage: z.string().trim().min(1).max(64),
  modules: z.array(CodeModuleSchema).min(1).max(100),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCodeGrillSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["READY", "REVIEWED", "STALE", "DEGRADED_FALLBACK"]).optional(),
});

export type CodeModuleInput = z.infer<typeof CodeModuleSchema>;
export type CreateCodeGrillInput = z.infer<typeof CreateCodeGrillSchema>;

export interface CodeGrillQuestion {
  readonly index: number;
  readonly category: string;
  readonly filePath: string;
  readonly symbol: string;
  readonly question: string;
  readonly complexityWeight: number;
}

export interface CodeGrillResult {
  readonly repoName: string;
  readonly primaryLanguage: string;
  readonly repoAstDigestSha256: string;
  readonly totalModules: number;
  readonly totalSymbols: number;
  readonly totalLines: number;
  readonly questionCount: number;
  readonly questions: readonly CodeGrillQuestion[];
  readonly degradedFallbackUsed: boolean;
}

export interface F63HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CodeGrillSessionRow,
    { readonly repoName: string; readonly questionCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const DEFENSE_TEMPLATES: readonly {
  readonly category: string;
  readonly build: (filePath: string, symbol: string, language: string, repoName: string) => string;
}[] = [
  {
    category: "architecture",
    build: (filePath, symbol, language, repoName) =>
      `Why did you place ${symbol} inside ${filePath} in ${repoName} instead of isolating it in a separate ${language} module?`,
  },
  {
    category: "tradeoffs",
    build: (filePath, symbol) =>
      `Why did you choose the current implementation trade-off in ${symbol} (${filePath}) over a simpler alternative?`,
  },
  {
    category: "failure_modes",
    build: (filePath, symbol) =>
      `Why does ${symbol} in ${filePath} handle partial failures the way it does, and what breaks first under downstream latency?`,
  },
  {
    category: "concurrency",
    build: (filePath, symbol) =>
      `Why is ${symbol} in ${filePath} safe against concurrent calls or race conditions without additional locking?`,
  },
  {
    category: "data_integrity",
    build: (filePath, symbol) =>
      `Why do the invariants enforced by ${symbol} in ${filePath} guarantee consistent state on retries?`,
  },
  {
    category: "performance",
    build: (filePath, symbol) =>
      `Why won't ${symbol} in ${filePath} become a CPU or memory bottleneck at 10x input volume?`,
  },
  {
    category: "security",
    build: (filePath, symbol) =>
      `Why is input crossing into ${symbol} (${filePath}) trusted safely without risking injection or privilege escalation?`,
  },
  {
    category: "observability",
    build: (filePath, symbol) =>
      `Why did you instrument (or omit) telemetry around ${symbol} in ${filePath} to diagnose production regressions?`,
  },
  {
    category: "testing",
    build: (filePath, symbol) =>
      `Why do your current test seams around ${symbol} in ${filePath} catch behavioral regressions instead of just happy paths?`,
  },
  {
    category: "coupling",
    build: (filePath, symbol) =>
      `Why does ${filePath} expose ${symbol} with its current signature rather than a narrower interface?`,
  },
  {
    category: "error_handling",
    build: (filePath, symbol) =>
      `Why does ${symbol} in ${filePath} propagate or swallow errors in this exact way for callers?`,
  },
  {
    category: "scalability",
    build: (filePath, symbol, language) =>
      `Why is your ${language} data flow through ${symbol} in ${filePath} structured for horizontal scaling?`,
  },
  {
    category: "maintainability",
    build: (filePath, symbol) =>
      `Why is the complexity concentrated inside ${symbol} (${filePath}) justified for future maintainers?`,
  },
  {
    category: "boundaries",
    build: (filePath, symbol) =>
      `Why do validation and side effects sit at the current boundary in ${symbol} (${filePath})?`,
  },
  {
    category: "evolution",
    build: (filePath, symbol, _language, repoName) =>
      `Why would you rewrite or keep ${symbol} in ${filePath} first if ${repoName} had to support multi-region traffic?`,
  },
];

export function buildCodeGrillSession(
  input: CreateCodeGrillInput,
  degraded: boolean,
): CodeGrillResult {
  const sortedModules = [...input.modules].sort(
    (a, b) =>
      b.complexity - a.complexity ||
      b.lineCount - a.lineCount ||
      a.filePath.localeCompare(b.filePath),
  );

  const normalizedAst = {
    repoName: input.repoName,
    primaryLanguage: input.primaryLanguage,
    modules: sortedModules.map((m) => ({
      filePath: m.filePath,
      symbols: [...m.symbols].sort(),
      lineCount: m.lineCount,
      complexity: m.complexity,
    })),
  };
  const repoAstDigestSha256 = sha256Hex(canonicalJson(normalizedAst));

  const symbolTargets: {
    readonly filePath: string;
    readonly symbol: string;
    readonly complexity: number;
  }[] = [];
  for (const mod of sortedModules) {
    for (const symbol of mod.symbols) {
      symbolTargets.push({
        filePath: mod.filePath,
        symbol,
        complexity: mod.complexity,
      });
    }
  }

  const questions: CodeGrillQuestion[] = [];
  for (let i = 0; i < F63_QUESTION_COUNT; i += 1) {
    const target = symbolTargets[i % symbolTargets.length]!;
    const template = DEFENSE_TEMPLATES[i % DEFENSE_TEMPLATES.length]!;
    const questionText = degraded
      ? `[Degraded template] Why does ${target.symbol} in ${target.filePath} behave as implemented (${template.category})?`
      : template.build(
          target.filePath,
          target.symbol,
          input.primaryLanguage,
          input.repoName,
        );
    questions.push({
      index: i + 1,
      category: template.category,
      filePath: target.filePath,
      symbol: target.symbol,
      question: questionText,
      complexityWeight: Number(Math.min(1, target.complexity / 25).toFixed(3)),
    });
  }

  const totalSymbols = sortedModules.reduce((acc, m) => acc + m.symbols.length, 0);
  const totalLines = sortedModules.reduce((acc, m) => acc + m.lineCount, 0);

  return {
    repoName: input.repoName,
    primaryLanguage: input.primaryLanguage,
    repoAstDigestSha256,
    totalModules: sortedModules.length,
    totalSymbols,
    totalLines,
    questionCount: questions.length,
    questions,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F63HandlerDeps) {
  return deps?.repo ?? new PrismaCodeGrillSessionRepository();
}

function getLedger(deps?: F63HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F63HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CodeGrillSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    repoName: row.repoName,
    questionCount: row.questionCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF63List(
  request: Request,
  deps?: F63HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F63_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F63_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF63Create(
  request: Request,
  deps?: F63HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for code grill" } },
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

  const parsed = CreateCodeGrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid code grill payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted code grill session cannot be resurrected" } },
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
    const event = buildCloudEvent(F63_EVENT_TYPE, F63_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = buildCodeGrillSession(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "READY";
  const auditChecksum = computeChainedAuditChecksum(
    F63_GENESIS_CHECKSUM,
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
    repoName: result.repoName,
    questionCount: result.questionCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F63_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F63_EVENT_TYPE, F63_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF63Get(
  request: Request,
  id: string,
  deps?: F63HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Code grill session not found" } }, 404);
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF63Patch(
  request: Request,
  id: string,
  deps?: F63HandlerDeps,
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

  const parsed = PatchCodeGrillSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid code grill patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Code grill session not found" } }, 404);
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

  const nextStatus = parsed.data.status ?? existing.status;
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    existing.payloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: existing.payloadHash,
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(F63_EVENT_TYPE, F63_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF63Delete(
  request: Request,
  id: string,
  deps?: F63HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Code grill session not found" } }, 404);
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

export async function handleF63Stream(
  request: Request,
  id: string,
  deps?: F63HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Code grill session not found" } }, 404);
  }

  const event = buildCloudEvent(F63_EVENT_TYPE, F63_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
