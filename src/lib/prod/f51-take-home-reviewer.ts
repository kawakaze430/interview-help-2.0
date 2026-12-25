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
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaTakeHomeRepoReviewRepository,
  type TakeHomeRepoReviewRow,
} from "@/lib/prod/batch11-repositories";

export const F51_FEATURE_CODE = "R06-F51";
export const F51_EVENT_TYPE = "com.vitatalent.r06.take_home_repo_readme_reviewer.v1";
export const F51_EVENT_SOURCE = "/api/v2/prod/take-home-reviewer";
const F51_GENESIS_CHECKSUM = "0".repeat(64);
export const F51_REQUIRED_DEFENSE_QUESTIONS = 10;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const RepoFileSchema = z.object({
  path: z.string().trim().min(1).max(200),
  lines: z.number().int().min(1).max(50_000),
  hasTests: z.boolean(),
  complexityScore: z.number().min(1).max(100).default(15),
});

export const CreateTakeHomeReviewSchema = z.object({
  repoName: z.string().trim().min(2).max(120),
  readmeText: z.string().trim().min(10).max(12_000),
  files: z.array(RepoFileSchema).min(1).max(60),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchTakeHomeReviewSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["REVIEWED", "DEFENSE_READY", "NEEDS_TESTS", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateTakeHomeReviewInput = z.infer<typeof CreateTakeHomeReviewSchema>;

export interface DefenseQuestion {
  readonly index: number;
  readonly focusFile: string;
  readonly category: "architecture" | "testing" | "scaling" | "security" | "tradeoffs";
  readonly question: string;
}

export interface TakeHomeReviewResult {
  readonly repoName: string;
  readonly testCoveragePct: number;
  readonly readmeClarityScorePct: number;
  readonly overallRubricScorePct: number;
  readonly defenseQuestions: readonly DefenseQuestion[];
  readonly repoSnapshotSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F51HandlerDeps {
  readonly repo?: FeatureStateRepository<
    TakeHomeRepoReviewRow,
    { readonly repoName: string; readonly defenseQuestionCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const DEFENSE_TEMPLATES: readonly {
  readonly category: DefenseQuestion["category"];
  readonly build: (repo: string, file: string) => string;
}[] = [
  {
    category: "architecture",
    build: (r, f) => `In ${r}, why did you place core state transitions inside ${f} instead of a separate domain service?`,
  },
  {
    category: "testing",
    build: (r, f) => `Which failure modes in ${f} are currently untested in ${r}, and how would you assert them deterministically?`,
  },
  {
    category: "scaling",
    build: (r, f) => `If ${r} receives 100x concurrent writes, what becomes the first bottleneck in ${f}?`,
  },
  {
    category: "security",
    build: (r, f) => `How does ${f} in ${r} validate untrusted inputs and prevent cross-tenant data leakage?`,
  },
  {
    category: "tradeoffs",
    build: (r, f) => `What trade-off did you accept in ${f} to ship ${r} within the take-home timebox?`,
  },
  {
    category: "architecture",
    build: (r, f) => `How would you decompose ${f} in ${r} if a second team needed to extend it independently?`,
  },
  {
    category: "testing",
    build: (r, f) => `Walk through how you mocked external dependencies when verifying ${f} in ${r}.`,
  },
  {
    category: "scaling",
    build: (r, f) => `How does ${f} handle partial failure or retry storms without corrupting state in ${r}?`,
  },
  {
    category: "security",
    build: (r, f) => `Where are secrets, auth tokens, or rate limits enforced before execution reaches ${f} in ${r}?`,
  },
  {
    category: "tradeoffs",
    build: (r, f) => `If you had one extra day on ${r}, what is the single highest-leverage refactor you would make to ${f}?`,
  },
];

export function evaluateTakeHomeRepo(
  input: CreateTakeHomeReviewInput,
  degraded: boolean,
): TakeHomeReviewResult {
  const testedCount = input.files.filter((f) => f.hasTests).length;
  const testCoveragePct = Math.round((testedCount / input.files.length) * 100);

  const readmeLower = input.readmeText.toLowerCase();
  let readmePoints = 40;
  if (readmeLower.includes("install") || readmeLower.includes("setup")) readmePoints += 15;
  if (readmeLower.includes("test")) readmePoints += 15;
  if (readmeLower.includes("architecture") || readmeLower.includes("design")) readmePoints += 15;
  if (readmeLower.includes("trade") || readmeLower.includes("limit")) readmePoints += 15;
  const readmeClarityScorePct = Math.min(100, readmePoints);

  const sortedByComplexity = [...input.files].sort((a, b) => b.complexityScore - a.complexityScore);
  const defenseQuestions: DefenseQuestion[] = DEFENSE_TEMPLATES.map((tpl, idx) => {
    const file = sortedByComplexity[idx % sortedByComplexity.length]!;
    return {
      index: idx + 1,
      focusFile: file.path,
      category: tpl.category,
      question: tpl.build(input.repoName, file.path),
    };
  });

  const overallRubricScorePct = Math.round(testCoveragePct * 0.6 + readmeClarityScorePct * 0.4);
  const repoSnapshotSha256 = sha256Hex(
    `${input.repoName}|${input.files.map((f) => `${f.path}:${f.lines}:${f.hasTests}`).join(",")}`,
  );

  return {
    repoName: input.repoName,
    testCoveragePct,
    readmeClarityScorePct,
    overallRubricScorePct,
    defenseQuestions,
    repoSnapshotSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F51HandlerDeps) {
  return deps?.repo ?? new PrismaTakeHomeRepoReviewRepository();
}

function getLedger(deps?: F51HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F51HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: TakeHomeRepoReviewRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    repoName: row.repoName,
    defenseQuestionCount: row.defenseQuestionCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF51List(
  request: Request,
  deps?: F51HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F51_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F51_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF51Create(
  request: Request,
  deps?: F51HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for take-home review" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateTakeHomeReviewSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid take-home repo review payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted take-home review cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F51_EVENT_TYPE, F51_EVENT_SOURCE, existing.id, serializeRow(existing));
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: Number((performance.now() - startMs).toFixed(2)),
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

  const result = evaluateTakeHomeRepo(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.testCoveragePct < 50
      ? "NEEDS_TESTS"
      : "REVIEWED";
  const auditChecksum = computeChainedAuditChecksum(
    F51_GENESIS_CHECKSUM,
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
    defenseQuestionCount: result.defenseQuestions.length,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F51_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F51_EVENT_TYPE, F51_EVENT_SOURCE, created.id, serializeRow(created));
  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      event,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    201,
  );
}

export async function handleF51Get(
  request: Request,
  id: string,
  deps?: F51HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Take-home repo review not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF51Patch(
  request: Request,
  id: string,
  deps?: F51HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = PatchTakeHomeReviewSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid take-home repo review patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Take-home repo review not found" } }, 404);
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
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F51_EVENT_TYPE, F51_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF51Delete(
  request: Request,
  id: string,
  deps?: F51HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Take-home repo review not found" } }, 404);
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF51Stream(
  request: Request,
  id: string,
  deps?: F51HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Take-home repo review not found" } }, 404);
  }

  const event = buildCloudEvent(F51_EVENT_TYPE, F51_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
