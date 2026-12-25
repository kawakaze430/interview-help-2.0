import "server-only";

import type { NextRequest } from "next/server";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { authenticateAndAuthorize, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import {
  buildCloudEvent,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  measureLatencyMs,
  TenantResilienceController,
  validateDagAcyclic,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import {
  PrismaCompanyDossierRepository,
  PrismaUsageLedgerRepository,
  type CompanyDossierRow,
  type FeatureStateRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";

export const F05_EVENT_TYPE = "com.vitatalent.r06.company_interviewer_dossiers.v1";
export const F05_FEATURE_CODE = "R06-F05";
const F05_SOURCE = "/api/v2/interview_help_2_0/company-interviewer-dossiers";

const PolicyRuleSchema = z.object({
  id: z.string().min(1).max(60),
  ruleType: z.enum([
    "public_source_only",
    "pii_redaction",
    "interviewer_boundary",
    "prep_synthesis",
  ]),
  dependsOn: z.array(z.string().min(1).max(60)).max(10).default([]),
  failClosed: z.boolean().default(true),
});

const CompanySourceSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(160),
  url: z.string().url().max(300),
  isPublic: z.boolean().default(true),
  summary: z.string().min(3).max(800),
});

const InterviewerProfileSchema = z.object({
  name: z.string().min(1).max(120),
  role: z.string().min(1).max(120),
  publicSourceUrls: z.array(z.string().url().max(300)).max(10).default([]),
  prepNotes: z.string().min(1).max(1000),
});

export const CreateCompanyDossierSchema = z.object({
  companyName: z.string().min(1).max(140),
  companySlug: z
    .string()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "companySlug must be lowercase kebab-case"),
  targetRole: z.string().min(2).max(160),
  sources: z.array(CompanySourceSchema).min(1).max(30),
  interviewers: z.array(InterviewerProfileSchema).min(1).max(20),
  policyRules: z.array(PolicyRuleSchema).max(20).optional(),
});

export const UpdateCompanyDossierSchema = z.object({
  expectedVersion: z.number().int().positive(),
  companyName: z.string().min(1).max(140).optional(),
  companySlug: z
    .string()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "companySlug must be lowercase kebab-case")
    .optional(),
  targetRole: z.string().min(2).max(160).optional(),
  sources: z.array(CompanySourceSchema).min(1).max(30).optional(),
  interviewers: z.array(InterviewerProfileSchema).min(1).max(20).optional(),
  policyRules: z.array(PolicyRuleSchema).max(20).optional(),
});

export type CreateCompanyDossierInput = z.infer<typeof CreateCompanyDossierSchema>;
export type UpdateCompanyDossierInput = z.infer<typeof UpdateCompanyDossierSchema>;

export interface PolicyRuleEvaluation {
  readonly id: string;
  readonly ruleType:
    | "public_source_only"
    | "pii_redaction"
    | "interviewer_boundary"
    | "prep_synthesis";
  readonly failClosed: boolean;
  readonly passed: boolean;
}

export interface VerifiedCompanySource {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly sanitizedSummary: string;
}

export interface InterviewerPrepBrief {
  readonly name: string;
  readonly role: string;
  readonly verifiedPublicUrls: readonly string[];
  readonly sanitizedPrepNotes: string;
  readonly talkingPoints: readonly string[];
}

export interface CompanyDossierResult {
  readonly companyName: string;
  readonly companySlug: string;
  readonly targetRole: string;
  readonly topologicalOrder: readonly string[];
  readonly policyVerified: boolean;
  readonly evaluatedRules: readonly PolicyRuleEvaluation[];
  readonly verifiedSources: readonly VerifiedCompanySource[];
  readonly blockedSourcesCount: number;
  readonly piiRedactionsCount: number;
  readonly interviewerBriefs: readonly InterviewerPrepBrief[];
  readonly degradedFallbackUsed: boolean;
  readonly latencyMs: number;
}

export type CompanyDossierRepository = FeatureStateRepository<
  CompanyDossierRow,
  { companySlug: string; policyVerified: boolean }
>;

export interface F05HandlerDeps {
  readonly repo?: CompanyDossierRepository;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController();

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_PATTERN = /\b(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const GOV_ID_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/g;

function getDeps(overrides?: F05HandlerDeps) {
  return {
    repo: overrides?.repo ?? new PrismaCompanyDossierRepository(),
    usageLedger: overrides?.usageLedger ?? new PrismaUsageLedgerRepository(),
    authDeps: overrides?.authDeps,
    resilience: overrides?.resilience ?? defaultResilience,
    hmacKey: overrides?.hmacKey,
  };
}

function isVerifiedPublicHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    return host.includes(".");
  } catch {
    return false;
  }
}

function redactPiiText(input: string): { sanitized: string; redactions: number } {
  let redactions = 0;
  const replaceCounted = (text: string, regex: RegExp, token: string): string =>
    text.replace(regex, () => {
      redactions += 1;
      return token;
    });

  let out = replaceCounted(input, EMAIL_PATTERN, "[REDACTED_EMAIL]");
  out = replaceCounted(out, GOV_ID_PATTERN, "[REDACTED_ID]");
  out = replaceCounted(out, PHONE_PATTERN, "[REDACTED_PHONE]");
  return { sanitized: out, redactions };
}

export function verifyDossierAuditChecksum(
  row: Pick<CompanyDossierRow, "auditChecksum" | "tenantId" | "status" | "payloadHash">,
  previousChecksum = "GENESIS",
  hmacKey?: Uint8Array,
): boolean {
  return verifyChainedAuditChecksum(
    row.auditChecksum,
    previousChecksum,
    row.tenantId,
    row.status,
    row.payloadHash,
    hmacKey,
  );
}

/**
 * Pure deterministic Company & Interviewer Dossier Policy Engine.
 * Validates policy DAG acyclicity, enforces fail-closed public-source and PII redaction
 * boundaries, and synthesizes interviewer preparation briefs with < 500ms degraded fallback.
 */
export function evaluateCompanyDossierPolicy(
  input: CreateCompanyDossierInput,
  degraded: boolean,
): { ok: true; result: CompanyDossierResult } | { ok: false; cycleNodes: readonly string[] } {
  const start = performance.now();
  const rules = input.policyRules ?? [
    {
      id: "verify_public_sources",
      ruleType: "public_source_only" as const,
      dependsOn: [],
      failClosed: true,
    },
    {
      id: "redact_pii",
      ruleType: "pii_redaction" as const,
      dependsOn: ["verify_public_sources"],
      failClosed: true,
    },
    {
      id: "enforce_interviewer_boundary",
      ruleType: "interviewer_boundary" as const,
      dependsOn: ["redact_pii"],
      failClosed: true,
    },
    {
      id: "synthesize_prep_brief",
      ruleType: "prep_synthesis" as const,
      dependsOn: ["enforce_interviewer_boundary"],
      failClosed: true,
    },
  ];

  const nodes = rules.map((r) => r.id);
  const edges = rules.flatMap((r) => r.dependsOn.map((dep) => ({ from: dep, to: r.id })));
  const dag = validateDagAcyclic(nodes, edges);
  if (!dag.valid) {
    return { ok: false, cycleNodes: dag.cycleNodes };
  }

  let piiRedactionsCount = 0;
  let blockedSourcesCount = 0;
  const verifiedSources: VerifiedCompanySource[] = [];

  const sourceSlice = degraded ? input.sources.slice(0, 5) : input.sources;
  for (const src of sourceSlice) {
    if (!src.isPublic || !isVerifiedPublicHttpsUrl(src.url)) {
      blockedSourcesCount += 1;
      continue;
    }
    const cleaned = redactPiiText(src.summary);
    piiRedactionsCount += cleaned.redactions;
    verifiedSources.push({
      id: src.id,
      title: src.title.trim(),
      url: src.url,
      sanitizedSummary: cleaned.sanitized,
    });
  }

  const interviewerBriefs: InterviewerPrepBrief[] = [];
  let interviewerBoundaryViolations = 0;

  for (const interviewer of input.interviewers) {
    const verifiedPublicUrls = interviewer.publicSourceUrls.filter((u) =>
      isVerifiedPublicHttpsUrl(u),
    );
    if (verifiedPublicUrls.length < interviewer.publicSourceUrls.length) {
      interviewerBoundaryViolations += interviewer.publicSourceUrls.length - verifiedPublicUrls.length;
    }
    const cleanedNotes = redactPiiText(interviewer.prepNotes);
    piiRedactionsCount += cleanedNotes.redactions;

    const talkingPoints: string[] = degraded
      ? [
          `Align ${input.targetRole} examples with ${input.companyName}'s verified public priorities.`,
        ]
      : [
          `Connect ${input.targetRole} impact to ${input.companyName}'s public initiatives (${verifiedSources.length} verified sources).`,
          `Tailor discussion for ${interviewer.role}: ${cleanedNotes.sanitized.slice(0, 140)}`,
        ];

    interviewerBriefs.push({
      name: interviewer.name.trim(),
      role: interviewer.role.trim(),
      verifiedPublicUrls,
      sanitizedPrepNotes: cleanedNotes.sanitized,
      talkingPoints,
    });
  }

  const ruleMap = new Map(rules.map((r) => [r.id, r]));
  const evaluatedRules: PolicyRuleEvaluation[] = [];

  for (const nodeId of dag.order) {
    const rule = ruleMap.get(nodeId);
    if (!rule) continue;
    let passed = true;
    if (rule.ruleType === "public_source_only") {
      passed = verifiedSources.length > 0 && blockedSourcesCount === 0;
    } else if (rule.ruleType === "pii_redaction") {
      passed = true;
    } else if (rule.ruleType === "interviewer_boundary") {
      passed = interviewerBoundaryViolations === 0 && interviewerBriefs.length > 0;
    } else if (rule.ruleType === "prep_synthesis") {
      passed = verifiedSources.length > 0 && interviewerBriefs.length > 0;
    }
    evaluatedRules.push({
      id: rule.id,
      ruleType: rule.ruleType,
      failClosed: rule.failClosed,
      passed,
    });
  }

  const policyVerified =
    verifiedSources.length > 0 &&
    evaluatedRules.every((evaluation) => !evaluation.failClosed || evaluation.passed);

  return {
    ok: true,
    result: {
      companyName: input.companyName.trim(),
      companySlug: input.companySlug,
      targetRole: input.targetRole.trim(),
      topologicalOrder: dag.order,
      policyVerified,
      evaluatedRules,
      verifiedSources,
      blockedSourcesCount,
      piiRedactionsCount,
      interviewerBriefs,
      degradedFallbackUsed: degraded,
      latencyMs: measureLatencyMs(start),
    },
  };
}

export async function handleF05List(request: NextRequest, overrides?: F05HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? limitParam : 50;
  const rows = await deps.repo.list(auth.principal.tenantId, limit);
  const usageTotal = await deps.usageLedger.sumUsage(auth.principal.tenantId, F05_FEATURE_CODE);
  return jsonNoStore({
    feature: F05_FEATURE_CODE,
    tenantId: auth.principal.tenantId,
    degraded: deps.resilience.isDegraded(auth.principal.tenantId),
    usageUnitsTotal: usageTotal,
    items: rows,
  });
}

export async function handleF05Create(request: NextRequest, overrides?: F05HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!deps.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Per-tenant rate limit exceeded." } },
      429,
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateCompanyDossierSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const payloadHash = computePayloadHash(parsed.data);
  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() || `auto-${payloadHash.slice(0, 24)}`;

  const existing = await deps.repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key already used with a different payload.",
          },
        },
        409,
      );
    }
    return jsonNoStore(
      {
        feature: F05_FEATURE_CODE,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F05_EVENT_TYPE, F05_SOURCE, existing.id, existing.resultJson),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = evaluateCompanyDossierPolicy(parsed.data, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: "CYCLIC_POLICY_DAG",
          message: "Policy rule dependency DAG contains a cycle and was rejected.",
          cycleNodes: computed.cycleNodes,
        },
      },
      400,
    );
  }

  const status = degraded
    ? "DEGRADED_COMPLETED"
    : computed.result.policyVerified
      ? "COMPLETED"
      : "POLICY_BLOCKED";
  const auditChecksum = computeChainedAuditChecksum(
    "GENESIS",
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );
  const checksumVerified = verifyChainedAuditChecksum(
    auditChecksum,
    "GENESIS",
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const created = await deps.repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
    companySlug: parsed.data.companySlug,
    policyVerified: computed.result.policyVerified,
  });

  await deps.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F05_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: parsed.data.sources.length + parsed.data.interviewers.length,
  });

  return jsonNoStore(
    {
      feature: F05_FEATURE_CODE,
      replayed: false,
      checksumVerified,
      record: created,
      event: buildCloudEvent(F05_EVENT_TYPE, F05_SOURCE, created.id, computed.result),
    },
    201,
  );
}

export async function handleF05Get(
  request: NextRequest,
  id: string,
  overrides?: F05HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Company & interviewer dossier not found." } },
      404,
    );
  }
  return jsonNoStore({ feature: F05_FEATURE_CODE, record: row });
}

export async function handleF05Patch(
  request: NextRequest,
  id: string,
  overrides?: F05HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = UpdateCompanyDossierSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const existing = await deps.repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Company & interviewer dossier not found." } },
      404,
    );
  }

  const prevPayload = existing.payloadJson as CreateCompanyDossierInput;
  const merged: CreateCompanyDossierInput = {
    companyName: parsed.data.companyName ?? prevPayload.companyName,
    companySlug: parsed.data.companySlug ?? prevPayload.companySlug,
    targetRole: parsed.data.targetRole ?? prevPayload.targetRole,
    sources: parsed.data.sources ?? prevPayload.sources,
    interviewers: parsed.data.interviewers ?? prevPayload.interviewers,
    policyRules: parsed.data.policyRules ?? prevPayload.policyRules,
  };

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const computed = evaluateCompanyDossierPolicy(merged, degraded);
  if (!computed.ok) {
    return jsonNoStore(
      {
        error: {
          code: "CYCLIC_POLICY_DAG",
          message: "Policy rule dependency DAG contains a cycle and was rejected.",
          cycleNodes: computed.cycleNodes,
        },
      },
      400,
    );
  }

  const payloadHash = computePayloadHash(merged);
  const status = degraded
    ? "DEGRADED_COMPLETED"
    : computed.result.policyVerified
      ? "COMPLETED"
      : "POLICY_BLOCKED";
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );
  const checksumVerified = verifyChainedAuditChecksum(
    auditChecksum,
    existing.auditChecksum,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const updated = await deps.repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status,
    payloadHash,
    payloadJson: merged as unknown as Prisma.InputJsonValue,
    resultJson: computed.result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
    companySlug: merged.companySlug,
    policyVerified: computed.result.policyVerified,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic lock failed: expectedVersion does not match current version.",
        },
      },
      409,
    );
  }

  return jsonNoStore({
    feature: F05_FEATURE_CODE,
    checksumVerified,
    record: updated,
    event: buildCloudEvent(F05_EVENT_TYPE, F05_SOURCE, updated.id, computed.result),
  });
}

export async function handleF05Delete(
  request: NextRequest,
  id: string,
  overrides?: F05HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await deps.repo.softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      {
        error: {
          code: "NOT_FOUND",
          message: "Company & interviewer dossier not found or already deleted.",
        },
      },
      404,
    );
  }

  return jsonNoStore({
    feature: F05_FEATURE_CODE,
    deleted: true,
    id,
    usageRefunded: false,
  });
}

export async function handleF05Stream(
  request: NextRequest,
  id: string,
  overrides?: F05HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Company & interviewer dossier not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F05_EVENT_TYPE, F05_SOURCE, row.id, {
      stage: "POLICY_CHECKPOINT_VERIFIED",
      version: row.version,
      policyVerified: row.policyVerified,
      auditChecksum: row.auditChecksum,
    }),
    buildCloudEvent(F05_EVENT_TYPE, F05_SOURCE, row.id, {
      stage: row.status,
      result: row.resultJson,
    }),
  ];
  return createSseResponse(events);
}
