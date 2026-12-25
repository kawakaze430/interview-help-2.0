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
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type OnboardingProgressRow,
  PrismaOnboardingProgressRepository,
} from "@/lib/prod/batch04-repositories";

export const F19_FEATURE_CODE = "R06-F19";
export const F19_EVENT_TYPE =
  "com.vitatalent.r06.zero_friction_importer_interactive_templates.v1";
export const F19_EVENT_SOURCE = "/api/v2/prod/onboarding-importer";
export const F19_LCP_BUDGET_MS = 1200;
const F19_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const ONBOARDING_STAGES = ["UPLOAD", "MAP_FIELDS", "PREVIEW", "READY"] as const;
export const OnboardingStageSchema = z.enum(ONBOARDING_STAGES);
export type OnboardingStage = z.infer<typeof OnboardingStageSchema>;

export const TemplateSlugSchema = z.enum(["resume", "star-bank", "target-role-matrix"]);
export type TemplateSlug = z.infer<typeof TemplateSlugSchema>;

export const ImportFormatSchema = z.enum(["csv", "json", "markdown"]);
export type ImportFormat = z.infer<typeof ImportFormatSchema>;

export interface InteractiveTemplateSpec {
  readonly slug: TemplateSlug;
  readonly title: string;
  readonly version: string;
  readonly requiredFields: readonly string[];
  readonly optionalFields: readonly string[];
  readonly interactiveWidgets: readonly string[];
  readonly fieldAliases: Readonly<Record<string, readonly string[]>>;
  readonly estimatedHydrationMs: number;
}

export const INTERACTIVE_TEMPLATE_CATALOG: Readonly<
  Record<TemplateSlug, InteractiveTemplateSpec>
> = {
  resume: {
    slug: "resume",
    title: "ATS-Ready Interactive Resume Template",
    version: "1.0.0",
    requiredFields: ["fullName", "email", "experience", "skills"],
    optionalFields: ["summary", "education", "certifications", "links"],
    interactiveWidgets: ["ats-score-preview", "bullet-impact-rewriter", "section-reorder"],
    fieldAliases: {
      fullName: ["name", "candidate_name", "candidate", "author"],
      email: ["email_address", "contact_email", "mail"],
      experience: ["work_history", "employment", "work_experience", "roles"],
      skills: ["core_skills", "technical_skills", "competencies", "stack"],
      summary: ["bio", "profile", "about", "headline"],
      education: ["degree", "school", "university", "academics"],
      certifications: ["certs", "licenses"],
      links: ["portfolio", "linkedin", "github", "url"],
    },
    estimatedHydrationMs: 320,
  },
  "star-bank": {
    slug: "star-bank",
    title: "Behavioral STAR Story Bank Template",
    version: "1.0.0",
    requiredFields: ["storyTitle", "situation", "task", "action", "result"],
    optionalFields: ["competency", "metrics", "roleLevel", "tags"],
    interactiveWidgets: ["star-completeness-meter", "metric-highlighter", "follow-up-drill"],
    fieldAliases: {
      storyTitle: ["title", "story", "headline", "name"],
      situation: ["context", "background", "s"],
      task: ["challenge", "goal", "objective", "t"],
      action: ["actions", "execution", "steps", "a"],
      result: ["outcome", "impact", "results", "r"],
      competency: ["leadership_principle", "theme", "category"],
      metrics: ["kpi", "numbers", "quantified_impact"],
      roleLevel: ["level", "seniority"],
      tags: ["labels", "keywords"],
    },
    estimatedHydrationMs: 280,
  },
  "target-role-matrix": {
    slug: "target-role-matrix",
    title: "Target Role & Pipeline Matrix Template",
    version: "1.0.0",
    requiredFields: ["company", "roleTitle", "level", "priority"],
    optionalFields: ["compensationBand", "applicationStage", "referralContact", "notes"],
    interactiveWidgets: ["fit-heatmap", "gap-checklist", "interview-timeline"],
    fieldAliases: {
      company: ["org", "organization", "employer", "account"],
      roleTitle: ["role", "title", "position", "job_title"],
      level: ["band", "grade", "seniority", "tier"],
      priority: ["rank", "tier_priority", "focus"],
      compensationBand: ["comp", "salary", "tc", "compensation"],
      applicationStage: ["stage", "status", "pipeline_stage"],
      referralContact: ["referral", "contact", "recruiter"],
      notes: ["comments", "details", "remarks"],
    },
    estimatedHydrationMs: 350,
  },
};

export const CreateOnboardingImporterSchema = z.object({
  templateSlug: TemplateSlugSchema,
  sourceFormat: ImportFormatSchema,
  rawContent: z.string().trim().min(1).max(100_000),
  stage: OnboardingStageSchema.default("UPLOAD"),
  fieldMappings: z
    .record(z.string().trim().min(1).max(80), z.string().trim().min(1).max(80))
    .default({}),
  clientMeasuredLcpMs: z.number().min(0).max(30_000).optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchOnboardingImporterSchema = z.object({
  expectedVersion: z.number().int().min(1),
  stage: OnboardingStageSchema.optional(),
  fieldMappings: z
    .record(z.string().trim().min(1).max(80), z.string().trim().min(1).max(80))
    .optional(),
  rawContent: z.string().trim().min(1).max(100_000).optional(),
  clientMeasuredLcpMs: z.number().min(0).max(30_000).optional(),
  status: z.enum(["IN_PROGRESS", "COMPLETED", "DEGRADED_COMPLETED"]).optional(),
});

export type CreateOnboardingImporterInput = z.infer<typeof CreateOnboardingImporterSchema>;

export interface FieldMappingEntry {
  readonly sourceField: string;
  readonly targetField: string;
  readonly strategy: "explicit" | "exact" | "alias";
  readonly required: boolean;
}

export interface ImportValidationReport {
  readonly detectedFormat: ImportFormat;
  readonly parsedRecordCount: number;
  readonly detectedSourceFields: readonly string[];
  readonly resolvedMappings: readonly FieldMappingEntry[];
  readonly mappedRequiredFields: readonly string[];
  readonly missingRequiredFields: readonly string[];
  readonly unmappedSourceFields: readonly string[];
  readonly warnings: readonly string[];
  readonly isValid: boolean;
}

export interface LcpReadinessReport {
  readonly budgetMs: number;
  readonly measuredOrEstimatedLcpMs: number;
  readonly lcpCompliant: boolean;
  readonly hydrationStrategy: "progressive-island" | "degraded-static-shell";
}

export interface OnboardingImporterResult {
  readonly stage: OnboardingStage;
  readonly nextStage: OnboardingStage | null;
  readonly template: {
    readonly slug: TemplateSlug;
    readonly title: string;
    readonly version: string;
    readonly interactiveWidgets: readonly string[];
  };
  readonly validationReport: ImportValidationReport;
  readonly completionPercent: number;
  readonly lcpReadiness: LcpReadinessReport;
  readonly degradedFallbackUsed: boolean;
}

export interface F19HandlerDeps {
  readonly repo?: FeatureStateRepository<
    OnboardingProgressRow,
    { readonly templateSlug: string; readonly completionPercent: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function resolveInteractiveTemplate(slug: TemplateSlug): InteractiveTemplateSpec {
  return INTERACTIVE_TEMPLATE_CATALOG[slug];
}

export function canTransitionOnboardingStage(
  from: OnboardingStage,
  to: OnboardingStage,
): boolean {
  const fromIdx = ONBOARDING_STAGES.indexOf(from);
  const toIdx = ONBOARDING_STAGES.indexOf(to);
  return toIdx === fromIdx || toIdx === fromIdx + 1;
}

export function getNextOnboardingStage(stage: OnboardingStage): OnboardingStage | null {
  const idx = ONBOARDING_STAGES.indexOf(stage);
  if (idx < 0 || idx >= ONBOARDING_STAGES.length - 1) return null;
  return ONBOARDING_STAGES[idx + 1] ?? null;
}

function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseCsvFields(rawContent: string): {
  readonly fields: readonly string[];
  readonly recordCount: number;
  readonly warnings: readonly string[];
} {
  const lines = rawContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return { fields: [], recordCount: 0, warnings: ["Empty CSV payload."] };
  }
  const headerLine = lines[0] ?? "";
  const fields = Array.from(
    new Set(
      headerLine
        .split(",")
        .map((cell) => cell.trim().replace(/^["']|["']$/g, ""))
        .filter((cell) => cell.length > 0),
    ),
  );
  const recordCount = Math.max(0, lines.length - 1);
  const warnings: string[] = [];
  if (recordCount === 0) {
    warnings.push("CSV contains a header row but no data rows.");
  }
  return { fields, recordCount, warnings };
}

function parseJsonFields(rawContent: string): {
  readonly fields: readonly string[];
  readonly recordCount: number;
  readonly warnings: readonly string[];
} {
  try {
    const parsed: unknown = JSON.parse(rawContent);
    const records: Record<string, unknown>[] = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          records.push(item as Record<string, unknown>);
        }
      }
    } else if (parsed !== null && typeof parsed === "object") {
      records.push(parsed as Record<string, unknown>);
    } else {
      return {
        fields: [],
        recordCount: 0,
        warnings: ["JSON root must be an object or array of objects."],
      };
    }

    const fieldSet = new Set<string>();
    for (const rec of records) {
      for (const key of Object.keys(rec)) {
        const trimmed = key.trim();
        if (trimmed.length > 0) fieldSet.add(trimmed);
      }
    }
    return {
      fields: Array.from(fieldSet),
      recordCount: records.length,
      warnings: records.length === 0 ? ["JSON array contained no object records."] : [],
    };
  } catch {
    return {
      fields: [],
      recordCount: 0,
      warnings: ["Invalid JSON syntax in rawContent."],
    };
  }
}

function parseMarkdownFields(rawContent: string): {
  readonly fields: readonly string[];
  readonly recordCount: number;
  readonly warnings: readonly string[];
} {
  const lines = rawContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const fieldSet = new Set<string>();

  // Detect pipe table header if present
  const tableLines = lines.filter((line) => line.startsWith("|") && line.endsWith("|"));
  if (tableLines.length >= 2) {
    const headerCells = (tableLines[0] ?? "")
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => cell.length > 0);
    for (const cell of headerCells) {
      fieldSet.add(cell);
    }
    const dataRows = tableLines.slice(1).filter((line) => !/^\|[\s:|-]+\|$/.test(line));
    return {
      fields: Array.from(fieldSet),
      recordCount: dataRows.length,
      warnings: dataRows.length === 0 ? ["Markdown table has no data rows."] : [],
    };
  }

  // Detect headings (## Field) and key-value bullets (- **Field**: value or Field: value)
  let nonHeaderLines = 0;
  for (const line of lines) {
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(line);
    if (headingMatch?.[1]) {
      fieldSet.add(headingMatch[1].trim());
      continue;
    }
    const kvMatch = /^(?:[-*]\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z0-9 _-]{0,40})(?:\*\*|__)?\s*:\s*(.+)$/.exec(
      line,
    );
    if (kvMatch?.[1]) {
      fieldSet.add(kvMatch[1].trim());
      nonHeaderLines += 1;
      continue;
    }
    nonHeaderLines += 1;
  }

  const recordCount = fieldSet.size > 0 && nonHeaderLines > 0 ? 1 : 0;
  return {
    fields: Array.from(fieldSet),
    recordCount,
    warnings: recordCount === 0 ? ["No structured Markdown headings or key-value fields found."] : [],
  };
}

/**
 * Deterministic Zero-Friction Importer & Interactive Templates evaluation engine:
 * - Resolves the interactive template catalog specification.
 * - Parses CSV, JSON, or Markdown payloads deterministically.
 * - Maps source fields to required/optional template fields (explicit -> exact -> alias).
 * - Computes monotonic progressive-disclosure completion percentage (0..100).
 * - Evaluates LCP < 1.2s readiness budget.
 */
export function evaluateOnboardingImport(
  input: CreateOnboardingImporterInput,
  degraded: boolean,
): OnboardingImporterResult {
  const template = resolveInteractiveTemplate(input.templateSlug);
  const allTemplateFields = [...template.requiredFields, ...template.optionalFields];
  const requiredSet = new Set(template.requiredFields);
  const normalizedTargetLookup = new Map<string, string>();
  for (const field of allTemplateFields) {
    normalizedTargetLookup.set(normalizeKey(field), field);
  }

  const aliasLookup = new Map<string, string>();
  if (!degraded) {
    for (const [targetField, aliases] of Object.entries(template.fieldAliases)) {
      for (const alias of aliases) {
        aliasLookup.set(normalizeKey(alias), targetField);
      }
    }
  }

  const parsed =
    input.sourceFormat === "csv"
      ? parseCsvFields(input.rawContent)
      : input.sourceFormat === "json"
        ? parseJsonFields(input.rawContent)
        : parseMarkdownFields(input.rawContent);

  const resolvedMappings: FieldMappingEntry[] = [];
  const mappedTargets = new Set<string>();
  const unmappedSourceFields: string[] = [];
  const warnings = [...parsed.warnings];

  for (const sourceField of parsed.fields) {
    const explicitTarget = input.fieldMappings[sourceField];
    if (explicitTarget && allTemplateFields.includes(explicitTarget)) {
      resolvedMappings.push({
        sourceField,
        targetField: explicitTarget,
        strategy: "explicit",
        required: requiredSet.has(explicitTarget),
      });
      mappedTargets.add(explicitTarget);
      continue;
    }

    const norm = normalizeKey(sourceField);
    const exactMatch = normalizedTargetLookup.get(norm);
    if (exactMatch) {
      resolvedMappings.push({
        sourceField,
        targetField: exactMatch,
        strategy: "exact",
        required: requiredSet.has(exactMatch),
      });
      mappedTargets.add(exactMatch);
      continue;
    }

    const aliasMatch = aliasLookup.get(norm);
    if (aliasMatch) {
      resolvedMappings.push({
        sourceField,
        targetField: aliasMatch,
        strategy: "alias",
        required: requiredSet.has(aliasMatch),
      });
      mappedTargets.add(aliasMatch);
      continue;
    }

    unmappedSourceFields.push(sourceField);
  }

  const mappedRequiredFields = template.requiredFields.filter((f) => mappedTargets.has(f));
  const missingRequiredFields = template.requiredFields.filter((f) => !mappedTargets.has(f));
  if (missingRequiredFields.length > 0) {
    warnings.push(`Missing required template fields: ${missingRequiredFields.join(", ")}.`);
  }

  const requiredCoverage =
    template.requiredFields.length > 0
      ? mappedRequiredFields.length / template.requiredFields.length
      : 1;

  let completionPercent: number;
  switch (input.stage) {
    case "UPLOAD":
      completionPercent = parsed.recordCount > 0 ? 25 : 10;
      break;
    case "MAP_FIELDS":
      completionPercent = Math.round(25 + requiredCoverage * 35);
      break;
    case "PREVIEW":
      completionPercent = Math.round(60 + requiredCoverage * 25);
      break;
    case "READY":
      completionPercent =
        parsed.recordCount > 0 && missingRequiredFields.length === 0
          ? 100
          : Math.round(75 + requiredCoverage * 20);
      break;
  }
  completionPercent = Math.max(0, Math.min(100, completionPercent));

  const payloadOverheadMs = Math.min(400, Math.round(input.rawContent.length / 250));
  const estimatedLcpMs = degraded
    ? Math.min(900, Math.round(template.estimatedHydrationMs * 0.75) + 60)
    : template.estimatedHydrationMs + payloadOverheadMs + 120;
  const measuredOrEstimatedLcpMs =
    input.clientMeasuredLcpMs !== undefined
      ? Number(input.clientMeasuredLcpMs.toFixed(2))
      : estimatedLcpMs;

  return {
    stage: input.stage,
    nextStage: getNextOnboardingStage(input.stage),
    template: {
      slug: template.slug,
      title: template.title,
      version: template.version,
      interactiveWidgets: degraded
        ? template.interactiveWidgets.slice(0, 1)
        : template.interactiveWidgets,
    },
    validationReport: {
      detectedFormat: input.sourceFormat,
      parsedRecordCount: parsed.recordCount,
      detectedSourceFields: parsed.fields,
      resolvedMappings,
      mappedRequiredFields,
      missingRequiredFields,
      unmappedSourceFields,
      warnings,
      isValid: parsed.recordCount > 0 && missingRequiredFields.length === 0,
    },
    completionPercent,
    lcpReadiness: {
      budgetMs: F19_LCP_BUDGET_MS,
      measuredOrEstimatedLcpMs,
      lcpCompliant: measuredOrEstimatedLcpMs < F19_LCP_BUDGET_MS,
      hydrationStrategy: degraded ? "degraded-static-shell" : "progressive-island",
    },
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F19HandlerDeps) {
  return deps?.repo ?? new PrismaOnboardingProgressRepository();
}

function getLedger(deps?: F19HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F19HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: OnboardingProgressRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    templateSlug: row.templateSlug,
    completionPercent: row.completionPercent,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function deriveRowStatus(stage: OnboardingStage, degraded: boolean): string {
  if (degraded) return "DEGRADED_COMPLETED";
  return stage === "READY" ? "COMPLETED" : "IN_PROGRESS";
}

export async function handleF19List(
  request: Request,
  deps?: F19HandlerDeps,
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

  const rows = await getRepo(deps).list(auth.principal.tenantId, 50);
  const usageUnitsTotal = await getLedger(deps).sumUsage(
    auth.principal.tenantId,
    F19_FEATURE_CODE,
  );
  return jsonNoStore(
    {
      items: rows.map(serializeRow),
      count: rows.length,
      templates: Object.values(INTERACTIVE_TEMPLATE_CATALOG).map((t) => ({
        slug: t.slug,
        title: t.title,
        version: t.version,
        requiredFields: t.requiredFields,
        interactiveWidgets: t.interactiveWidgets,
      })),
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF19Create(
  request: Request,
  deps?: F19HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateOnboardingImporterSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid onboarding importer payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "TENANT_MISMATCH", message: "Cross-tenant write forbidden." } },
      403,
    );
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted resource cannot be resurrected via idempotency replay.",
          },
        },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key reused with different payload.",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(
      F19_EVENT_TYPE,
      F19_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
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
  const result = evaluateOnboardingImport(input, degraded);
  const status = deriveRowStatus(input.stage, degraded);
  const auditChecksum = computeChainedAuditChecksum(
    F19_GENESIS_CHECKSUM,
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
    templateSlug: input.templateSlug,
    completionPercent: result.completionPercent,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F19_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F19_EVENT_TYPE,
    F19_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );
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

export async function handleF19Get(
  request: Request,
  id: string,
  deps?: F19HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Onboarding importer record not found." } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF19Patch(
  request: Request,
  id: string,
  deps?: F19HandlerDeps,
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
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = PatchOnboardingImporterSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid PATCH payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Onboarding importer record not found." } },
      404,
    );
  }

  const prev = (existing.payloadJson ?? {}) as Partial<CreateOnboardingImporterInput>;
  const prevStage: OnboardingStage = prev.stage ?? "UPLOAD";
  const nextStage: OnboardingStage = parsed.data.stage ?? prevStage;

  if (!canTransitionOnboardingStage(prevStage, nextStage)) {
    return jsonNoStore(
      {
        error: {
          code: "INVALID_STAGE_TRANSITION",
          message: `Progressive disclosure forbids transitioning directly from ${prevStage} to ${nextStage}.`,
        },
      },
      400,
    );
  }

  const parsedSlug = TemplateSlugSchema.safeParse(prev.templateSlug ?? existing.templateSlug);
  const templateSlug: TemplateSlug = parsedSlug.success ? parsedSlug.data : "resume";

  const mergedInput: CreateOnboardingImporterInput = {
    templateSlug,
    sourceFormat: prev.sourceFormat ?? "csv",
    rawContent: parsed.data.rawContent ?? prev.rawContent ?? "fullName,email,experience,skills\n",
    stage: nextStage,
    fieldMappings: parsed.data.fieldMappings ?? prev.fieldMappings ?? {},
    clientMeasuredLcpMs: parsed.data.clientMeasuredLcpMs ?? prev.clientMeasuredLcpMs,
    simulateDegraded: prev.simulateDegraded ?? existing.degradedFallbackUsed,
  };

  const result = evaluateOnboardingImport(mergedInput, existing.degradedFallbackUsed);
  const nextStatus =
    parsed.data.status ?? deriveRowStatus(nextStage, existing.degradedFallbackUsed);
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
    templateSlug,
    completionPercent: result.completionPercent,
    payloadJson: mergedInput as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic lock expectedVersion mismatch.",
        },
      },
      409,
    );
  }

  const event = buildCloudEvent(
    F19_EVENT_TYPE,
    F19_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF19Delete(
  request: Request,
  id: string,
  deps?: F19HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Onboarding importer record not found." } },
      404,
    );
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

export async function handleF19Stream(
  request: Request,
  id: string,
  deps?: F19HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Onboarding importer record not found." } },
      404,
    );
  }

  const resultObj = row.resultJson as Partial<OnboardingImporterResult> | null;
  const events = [
    buildCloudEvent(F19_EVENT_TYPE, F19_EVENT_SOURCE, row.id, {
      stage: resultObj?.stage ?? "UPLOAD",
      templateSlug: row.templateSlug,
      completionPercent: row.completionPercent,
      lcpCompliant: resultObj?.lcpReadiness?.lcpCompliant ?? true,
    }),
    buildCloudEvent(F19_EVENT_TYPE, F19_EVENT_SOURCE, row.id, {
      stage: "ONBOARDING_SNAPSHOT_SEALED",
      status: row.status,
      auditChecksum: row.auditChecksum,
    }),
  ];
  return createSseResponse(events);
}
