import "server-only";

import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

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
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type JobClipperRow,
  PrismaJobClipperRepository,
} from "@/lib/prod/batch02-repositories";

export const F06_FEATURE_CODE = "R06-F06";
export const F06_EVENT_TYPE = "com.vitatalent.r06.browser_job_clipper_extension.v1";
export const F06_EVENT_SOURCE = "/api/v2/prod/job-clipper";
const F06_GENESIS_CHECKSUM = "0".repeat(64);
const F06_HARD_MEMORY_CEILING_MB = 512;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const RankedSourceItemSchema = z.object({
  docId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(200),
  source: z.enum(["linkedin", "greenhouse", "lever", "workday", "ashby", "custom"]),
  rank: z.number().int().min(1).max(10_000),
  aclBit: z.number().int().min(0).max(30).default(0),
  salaryMinUsd: z.number().int().min(0).max(2_000_000).optional(),
  remote: z.boolean().default(false),
});

export const CreateJobClipperSchema = z.object({
  jobUrl: z.string().trim().url().max(2048),
  jobTitle: z.string().trim().min(2).max(200),
  companyName: z.string().trim().min(1).max(160),
  queryText: z.string().trim().min(1).max(500).default("software engineer"),
  predicates: z
    .object({
      remoteOnly: z.boolean().default(false),
      minSalaryUsd: z.number().int().min(0).max(2_000_000).default(0),
      allowedAclMask: z.number().int().min(1).max(0x7fffffff).default(0x7fffffff),
    })
    .default({ remoteOnly: false, minSalaryUsd: 0, allowedAclMask: 0x7fffffff }),
  federatedHits: z.array(RankedSourceItemSchema).min(1).max(200).optional(),
  estimatedRowsToScan: z.number().int().min(1).max(50_000_000).default(100_000),
  rrfK: z.number().int().min(1).max(200).default(60),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchJobClipperSchema = z.object({
  expectedVersion: z.number().int().min(1),
  jobTitle: z.string().trim().min(2).max(200).optional(),
  queryText: z.string().trim().min(1).max(500).optional(),
  estimatedRowsToScan: z.number().int().min(1).max(50_000_000).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "INDEXED"]).optional(),
});

export type CreateJobClipperInput = z.infer<typeof CreateJobClipperSchema>;

export interface FusedJobHit {
  readonly docId: string;
  readonly title: string;
  readonly sources: readonly string[];
  readonly rrfScore: number;
  readonly remote: boolean;
  readonly salaryMinUsd: number | null;
}

export interface JobClipperPlanResult {
  readonly sourceDomain: string;
  readonly jobTitle: string;
  readonly companyName: string;
  readonly predicatePushdownApplied: readonly string[];
  readonly preFilterBitmapMask: number;
  readonly filteredOutByAcl: number;
  readonly filteredOutByPredicate: number;
  readonly estimatedMemoryMb: number;
  readonly spillToDiskActivated: boolean;
  readonly hardMemoryCeilingMb: number;
  readonly estimatedCostUnits: number;
  readonly fusedResults: readonly FusedJobHit[];
  readonly degradedFallbackUsed: boolean;
  readonly slaTargetMs: number;
}

export interface F06HandlerDeps {
  readonly repo?: FeatureStateRepository<
    JobClipperRow,
    { readonly sourceDomain: string; readonly estimatedMemoryMb: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function isPrivateOrForbiddenHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".local") ||
    lower === "metadata.google.internal" ||
    lower === "169.254.169.254"
  ) {
    return true;
  }
  const ipType = isIP(lower);
  if (ipType === 4) {
    const parts = lower.split(".").map((n) => Number(n));
    const [a = 0, b = 0] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (ipType === 6) {
    if (lower === "::1" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
      return true;
    }
  }
  return false;
}

export function validateClipperUrl(rawUrl: string): { ok: true; domain: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid URL format." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "Only http/https job URLs are permitted." };
  }
  if (isPrivateOrForbiddenHost(parsed.hostname)) {
    return { ok: false, reason: "SSRF blocked: private, loopback, or metadata hosts are forbidden." };
  }
  return { ok: true, domain: parsed.hostname.toLowerCase() };
}

/**
 * Cost-based query planner with predicate pushdown, R22 pre-filter bitmap intersection,
 * Reciprocal Rank Fusion (RRF), and 512 MB spill-to-disk memory ceiling enforcement.
 */
export function executeJobClipperPlan(
  input: CreateJobClipperInput,
  sourceDomain: string,
  degraded: boolean,
): JobClipperPlanResult {
  const hits = input.federatedHits ?? [
    {
      docId: `clip-${sourceDomain}-1`,
      title: input.jobTitle,
      source: "custom" as const,
      rank: 1,
      aclBit: 0,
      salaryMinUsd: input.predicates.minSalaryUsd > 0 ? input.predicates.minSalaryUsd : 160_000,
      remote: input.predicates.remoteOnly,
    },
  ];

  const pushdown: string[] = ["tenant_id = $tenant", "deleted_at IS NULL"];
  if (input.predicates.remoteOnly) pushdown.push("remote = true");
  if (input.predicates.minSalaryUsd > 0) {
    pushdown.push(`salary_min_usd >= ${input.predicates.minSalaryUsd}`);
  }
  pushdown.push(`(acl_bitmap & ${input.predicates.allowedAclMask}) != 0`);

  let filteredOutByAcl = 0;
  let filteredOutByPredicate = 0;

  const byDoc = new Map<
    string,
    { title: string; sources: Set<string>; rrfScore: number; remote: boolean; salaryMinUsd: number | null }
  >();

  for (const hit of hits) {
    const bit = 1 << hit.aclBit;
    if ((input.predicates.allowedAclMask & bit) === 0) {
      filteredOutByAcl += 1;
      continue;
    }
    if (input.predicates.remoteOnly && !hit.remote) {
      filteredOutByPredicate += 1;
      continue;
    }
    if (
      input.predicates.minSalaryUsd > 0 &&
      (hit.salaryMinUsd === undefined || hit.salaryMinUsd < input.predicates.minSalaryUsd)
    ) {
      filteredOutByPredicate += 1;
      continue;
    }

    const rrfDelta = 1 / (input.rrfK + hit.rank);
    const existing = byDoc.get(hit.docId);
    if (!existing) {
      byDoc.set(hit.docId, {
        title: hit.title,
        sources: new Set([hit.source]),
        rrfScore: rrfDelta,
        remote: hit.remote,
        salaryMinUsd: hit.salaryMinUsd ?? null,
      });
    } else {
      existing.sources.add(hit.source);
      existing.rrfScore += rrfDelta;
    }
  }

  const fusedResults: FusedJobHit[] = Array.from(byDoc.entries())
    .map(([docId, val]) => ({
      docId,
      title: val.title,
      sources: Array.from(val.sources).sort(),
      rrfScore: Number(val.rrfScore.toFixed(6)),
      remote: val.remote,
      salaryMinUsd: val.salaryMinUsd,
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore || a.docId.localeCompare(b.docId));

  // Estimate working memory (~0.0002 MB per scanned row, capped at 512 MB with spill-to-disk)
  const rawMemoryMb = Math.max(1, Math.ceil((input.estimatedRowsToScan * 0.0002) / (degraded ? 2 : 1)));
  const spillToDiskActivated = rawMemoryMb > F06_HARD_MEMORY_CEILING_MB;
  const estimatedMemoryMb = Math.min(rawMemoryMb, F06_HARD_MEMORY_CEILING_MB);
  const estimatedCostUnits = Math.max(
    1,
    Math.round(Math.log2(input.estimatedRowsToScan + 1) * (spillToDiskActivated ? 2.5 : 1)),
  );

  return {
    sourceDomain,
    jobTitle: input.jobTitle,
    companyName: input.companyName,
    predicatePushdownApplied: pushdown,
    preFilterBitmapMask: input.predicates.allowedAclMask,
    filteredOutByAcl,
    filteredOutByPredicate,
    estimatedMemoryMb,
    spillToDiskActivated,
    hardMemoryCeilingMb: F06_HARD_MEMORY_CEILING_MB,
    estimatedCostUnits,
    fusedResults: degraded ? fusedResults.slice(0, 5) : fusedResults,
    degradedFallbackUsed: degraded,
    slaTargetMs: 120,
  };
}

function getRepo(deps?: F06HandlerDeps) {
  return deps?.repo ?? new PrismaJobClipperRepository();
}

function getLedger(deps?: F06HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F06HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: JobClipperRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    sourceDomain: row.sourceDomain,
    estimatedMemoryMb: row.estimatedMemoryMb,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF06List(request: Request, deps?: F06HandlerDeps): Promise<NextResponse> {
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

  const rows = await getRepo(deps).list(auth.principal.tenantId, 50);
  const usageUnitsTotal = await getLedger(deps).sumUsage(auth.principal.tenantId, F06_FEATURE_CODE);
  return jsonNoStore(
    {
      items: rows.map(serializeRow),
      count: rows.length,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF06Create(request: Request, deps?: F06HandlerDeps): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }

  const parsed = CreateJobClipperSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Invalid job clipper payload.", issues: parsed.error.issues } },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore({ error: { code: "TENANT_MISMATCH", message: "Cross-tenant write forbidden." } }, 403);
  }

  const urlCheck = validateClipperUrl(input.jobUrl);
  if (!urlCheck.ok) {
    return jsonNoStore({ error: { code: "SSRF_BLOCKED", message: urlCheck.reason } }, 400);
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        { error: { code: "NOT_FOUND", message: "Deleted resource cannot be resurrected via idempotency replay." } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency-Key reused with different payload." } },
        409,
      );
    }
    const event = buildCloudEvent(F06_EVENT_TYPE, F06_EVENT_SOURCE, existing.id, serializeRow(existing));
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: Number((performance.now() - startMs).toFixed(2)),
      },
      200,
    );
  }

  const degraded = input.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  const plan = executeJobClipperPlan(input, urlCheck.domain, degraded);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    F06_GENESIS_CHECKSUM,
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
    sourceDomain: urlCheck.domain,
    estimatedMemoryMb: plan.estimatedMemoryMb,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: plan as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F06_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F06_EVENT_TYPE, F06_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF06Get(
  request: Request,
  id: string,
  deps?: F06HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Job clipper record not found." } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF06Patch(
  request: Request,
  id: string,
  deps?: F06HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }
  const parsed = PatchJobClipperSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Invalid PATCH payload.", issues: parsed.error.issues } },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Job clipper record not found." } }, 404);
  }

  const prevPayload = (existing.payloadJson ?? {}) as Partial<CreateJobClipperInput>;
  const mergedInput: CreateJobClipperInput = {
    jobUrl: prevPayload.jobUrl ?? "https://jobs.example.com/role",
    jobTitle: parsed.data.jobTitle ?? prevPayload.jobTitle ?? "Engineer",
    companyName: prevPayload.companyName ?? "Company",
    queryText: parsed.data.queryText ?? prevPayload.queryText ?? "software engineer",
    predicates: prevPayload.predicates ?? { remoteOnly: false, minSalaryUsd: 0, allowedAclMask: 0x7fffffff },
    federatedHits: prevPayload.federatedHits,
    estimatedRowsToScan: parsed.data.estimatedRowsToScan ?? prevPayload.estimatedRowsToScan ?? 100_000,
    rrfK: prevPayload.rrfK ?? 60,
    simulateDegraded: prevPayload.simulateDegraded ?? false,
  };

  const plan = executeJobClipperPlan(mergedInput, existing.sourceDomain, existing.degradedFallbackUsed);
  const nextStatus = parsed.data.status ?? existing.status;
  const payloadHash = computePayloadHash(mergedInput);
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    payloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash,
    sourceDomain: existing.sourceDomain,
    estimatedMemoryMb: plan.estimatedMemoryMb,
    payloadJson: mergedInput as unknown as Prisma.InputJsonValue,
    resultJson: plan as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Optimistic lock expectedVersion mismatch." } },
      409,
    );
  }

  const event = buildCloudEvent(F06_EVENT_TYPE, F06_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF06Delete(
  request: Request,
  id: string,
  deps?: F06HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Job clipper record not found." } }, 404);
  }

  return jsonNoStore(
    {
      id,
      deleted: true,
      usageRefunded: false,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF06Stream(
  request: Request,
  id: string,
  deps?: F06HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Job clipper record not found." } }, 404);
  }

  const events = [
    buildCloudEvent(F06_EVENT_TYPE, F06_EVENT_SOURCE, row.id, {
      stage: "PLAN_COMPILED",
      sourceDomain: row.sourceDomain,
      estimatedMemoryMb: row.estimatedMemoryMb,
    }),
    buildCloudEvent(F06_EVENT_TYPE, F06_EVENT_SOURCE, row.id, {
      stage: "FUSION_COMPLETED",
      status: row.status,
      auditChecksum: row.auditChecksum,
    }),
  ];
  return createSseResponse(events);
}
