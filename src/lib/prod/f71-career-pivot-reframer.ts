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
  type CareerPivotReframeRow,
  PrismaCareerPivotReframeRepository,
} from "@/lib/prod/batch15-repositories";

export const F71_FEATURE_CODE = "R06-F71";
export const F71_EVENT_TYPE = "com.vitatalent.r06.career_pivot_narrative_reframer.v1";
export const F71_EVENT_SOURCE = "/api/v2/prod/career-pivot-reframer";
const F71_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const CreateCareerPivotReframeSchema = z.object({
  priorDomain: z.string().trim().min(2).max(120),
  targetRole: z.string().trim().min(2).max(120),
  transferableSkills: z.array(z.string().trim().min(2).max(80)).min(1).max(15),
  accomplishments: z.array(z.string().trim().min(4).max(240)).min(1).max(10),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCareerPivotReframeSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["DRAFT", "READY", "PRACTICED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateCareerPivotReframeInput = z.infer<typeof CreateCareerPivotReframeSchema>;

export interface PivotQaItem {
  readonly index: number;
  readonly objectionTheme: string;
  readonly question: string;
  readonly reframedAnswer: string;
  readonly evidenceAnchor: string;
}

export interface CareerPivotReframeResult {
  readonly priorDomain: string;
  readonly targetRole: string;
  readonly pitch60s: string;
  readonly pitchWordCount: number;
  readonly pivotQaCount: number;
  readonly pivotQas: readonly PivotQaItem[];
  readonly narrativeDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F71HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CareerPivotReframeRow,
    { readonly pivotQaCount: number; readonly pitchWordCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0).length;
}

export function generateCareerPivotReframe(
  input: CreateCareerPivotReframeInput,
  degraded: boolean,
): CareerPivotReframeResult {
  const skills = input.transferableSkills.map((s) => s.trim());
  const accomplishments = input.accomplishments.map((a) => a.trim());
  const primarySkill = skills[0] ?? "operational execution";
  const secondarySkill = skills[1] ?? primarySkill;
  const thirdSkill = skills[2] ?? secondarySkill;
  const topAccomplishment = accomplishments[0]!;
  const secondAccomplishment = accomplishments[1] ?? topAccomplishment;
  const skillList = skills.slice(0, 3).join(", ");

  const pitch60s = degraded
    ? `I am transitioning from ${input.priorDomain} into ${input.targetRole}, bringing proven strengths in ${skillList}. Most recently, I delivered the following outcome: ${topAccomplishment}. I am ready to apply this discipline immediately to drive measurable results as a ${input.targetRole}.`
    : `Over my career in ${input.priorDomain}, I built deep expertise in ${skillList} while operating under strict accountability and ambiguity. A concrete example is when ${topAccomplishment}, which required aligning cross-functional stakeholders and translating complex constraints into measurable outcomes. I am now intentionally pivoting into ${input.targetRole} because the core problems—prioritizing high-impact work, managing risk, and executing reliably—mirror what I have already solved at scale. For instance, ${secondAccomplishment} directly reflects how I will approach my first 90 days. I am excited to bring this ${input.priorDomain} rigor and fresh perspective to accelerate results in ${input.targetRole}.`;

  const pitchWordCount = countWords(pitch60s);

  const pivotQas: readonly PivotQaItem[] = [
    {
      index: 1,
      objectionTheme: "DOMAIN_GAP",
      question: `You come from ${input.priorDomain} rather than a traditional ${input.targetRole} path. How will you bridge the domain gap quickly?`,
      reframedAnswer: degraded
        ? `My foundation in ${primarySkill} transfers directly to ${input.targetRole}. I plan to close domain-specific terminology gaps within the first 30 days through structured onboarding.`
        : `While the industry context differs, the underlying mechanics of ${primarySkill} and ${secondarySkill} are identical. In ${input.priorDomain}, I ramped on unfamiliar frameworks quickly—for example, ${topAccomplishment}. I am pairing that ramp discipline with targeted study of ${input.targetRole} workflows so I contribute in weeks, not quarters.`,
      evidenceAnchor: topAccomplishment,
    },
    {
      index: 2,
      objectionTheme: "WHY_NOW_MOTIVATION",
      question: `Why pivot from ${input.priorDomain} into ${input.targetRole} now?`,
      reframedAnswer: degraded
        ? `I am seeking to apply my ${primarySkill} background in a higher-leverage ${input.targetRole} setting.`
        : `Across my work in ${input.priorDomain}, the moments with the highest impact consistently centered on ${primarySkill} and ${thirdSkill}. Pivoting into ${input.targetRole} is a deliberate progression to make those high-leverage capabilities my full-time focus, backed by the track record demonstrated when ${secondAccomplishment}.`,
      evidenceAnchor: secondAccomplishment,
    },
    {
      index: 3,
      objectionTheme: "CREDIBILITY_PROOF",
      question: `What concrete evidence shows you can deliver on day one as a ${input.targetRole}?`,
      reframedAnswer: degraded
        ? `Delivering ${topAccomplishment} demonstrates reliable execution transferable to ${input.targetRole}.`
        : `Judge me on measurable execution under constraint: ${topAccomplishment}. That outcome required ${primarySkill}, clear stakeholder alignment, and disciplined follow-through—the exact competencies a ${input.targetRole} relies on to deliver results without constant supervision.`,
      evidenceAnchor: topAccomplishment,
    },
    {
      index: 4,
      objectionTheme: "CULTURE_AND_PACE",
      question: `How does the pace and culture of ${input.priorDomain} translate to a ${input.targetRole} team?`,
      reframedAnswer: degraded
        ? `In ${input.priorDomain}, I maintained calm execution and clear communication, which supports fast-moving ${input.targetRole} teams.`
        : `Operating in ${input.priorDomain} trained me to communicate concisely, make defensible trade-offs with incomplete data, and adapt when priorities shift. When ${secondAccomplishment}, keeping teams aligned on outcomes rather than hierarchy directly translated into speed and reliability.`,
      evidenceAnchor: secondAccomplishment,
    },
    {
      index: 5,
      objectionTheme: "FIRST_90_DAYS_RISK",
      question: `What is your biggest risk as a career-pivot hire in ${input.targetRole}, and how do you mitigate it?`,
      reframedAnswer: degraded
        ? `The primary risk is learning local tools and norms. I mitigate it by establishing tight weekly feedback loops during my first 90 days.`
        : `The main risk is over-applying ${input.priorDomain} habits before validating local norms. I mitigate that by spending my first 30 days listening, mapping core metrics, and running small high-feedback experiments leveraging ${secondarySkill}—building trust early before scaling broader initiatives.`,
      evidenceAnchor: primarySkill,
    },
  ];

  const narrativeDigestSha256 = sha256Hex(
    `${input.priorDomain}|${input.targetRole}|${pitch60s}|${pivotQas.map((q) => `${q.index}:${q.objectionTheme}`).join(",")}`,
  );

  return {
    priorDomain: input.priorDomain,
    targetRole: input.targetRole,
    pitch60s,
    pitchWordCount,
    pivotQaCount: pivotQas.length,
    pivotQas,
    narrativeDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F71HandlerDeps) {
  return deps?.repo ?? new PrismaCareerPivotReframeRepository();
}

function getLedger(deps?: F71HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F71HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CareerPivotReframeRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    pivotQaCount: row.pivotQaCount,
    pitchWordCount: row.pitchWordCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF71List(
  request: Request,
  deps?: F71HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F71_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F71_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF71Create(
  request: Request,
  deps?: F71HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for career-pivot reframer" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateCareerPivotReframeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid career-pivot reframe payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted career-pivot reframe cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F71_EVENT_TYPE, F71_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = generateCareerPivotReframe(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "READY";
  const auditChecksum = computeChainedAuditChecksum(
    F71_GENESIS_CHECKSUM,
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
    pivotQaCount: result.pivotQaCount,
    pitchWordCount: result.pitchWordCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F71_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F71_EVENT_TYPE, F71_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF71Get(
  request: Request,
  id: string,
  deps?: F71HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Career-pivot reframe not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF71Patch(
  request: Request,
  id: string,
  deps?: F71HandlerDeps,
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

  const parsed = PatchCareerPivotReframeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid career-pivot reframe patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Career-pivot reframe not found" } }, 404);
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

  const event = buildCloudEvent(F71_EVENT_TYPE, F71_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF71Delete(
  request: Request,
  id: string,
  deps?: F71HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Career-pivot reframe not found" } }, 404);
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

export async function handleF71Stream(
  request: Request,
  id: string,
  deps?: F71HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Career-pivot reframe not found" } }, 404);
  }

  const event = buildCloudEvent(F71_EVENT_TYPE, F71_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
