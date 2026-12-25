import "server-only";

import type { NextResponse } from "next/server";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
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
  measureLatencyMs,
  TenantResilienceController,
  type CloudEventEnvelope,
} from "@/lib/prod/batch01-kernel";
import {
  PrismaAtsFitScorerRepository,
  PrismaUsageLedgerRepository,
  type AtsScoreRow,
  type FeatureStateRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";

export const F02_FEATURE_CODE = "R06-F02";
export const F02_CLOUDEVENT_TYPE = "com.vitatalent.r06.multi_factor_ats_fit_scorer.v1";
export const F02_CLOUDEVENT_SOURCE = "/api/v2/prod/ats-scorer";
export const F02_MAX_SKILLS_AND_KEYWORDS = 250;

export const F02_WEIGHTS = {
  keywordOverlap: 0.4,
  skillCoverage: 0.3,
  seniorityAlignment: 0.2,
  formattingHygiene: 0.1,
} as const;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "coach", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "coach", "member"];
const DELETE_ROLES: readonly ProdRole[] = ["owner", "admin", "coach", "member"];

const STOP_WORDS = new Set<string>([
  "with",
  "that",
  "this",
  "from",
  "have",
  "will",
  "your",
  "team",
  "work",
  "role",
  "about",
  "into",
  "their",
  "they",
  "them",
  "more",
  "than",
  "been",
  "were",
  "also",
  "must",
  "able",
  "years",
  "experience",
]);

const SENIORITY_RANK = {
  intern: 0,
  junior: 1,
  mid: 2,
  senior: 3,
  staff: 4,
  principal: 5,
  director: 6,
  executive: 7,
} as const;

export type SeniorityLevel = keyof typeof SENIORITY_RANK;

export const SeniorityLevelSchema = z.enum([
  "intern",
  "junior",
  "mid",
  "senior",
  "staff",
  "principal",
  "director",
  "executive",
]);

export const FormattingSignalsSchema = z.object({
  hasStandardHeadings: z.boolean().default(true),
  usesTablesOrColumns: z.boolean().default(false),
  hasContactInfo: z.boolean().default(true),
  wordCount: z.number().int().min(1).max(20_000).default(550),
  bulletCount: z.number().int().min(0).max(500).default(12),
  quantifiedBulletCount: z.number().int().min(0).max(500).default(6),
});

export type FormattingSignals = z.infer<typeof FormattingSignalsSchema>;

export const CreateAtsScoreSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
    candidateId: z.string().trim().min(1).max(128).optional(),
    jobId: z.string().trim().min(1).max(128).optional(),
    resumeText: z.string().trim().min(20).max(50_000),
    jobDescriptionText: z.string().trim().min(20).max(50_000),
    targetKeywords: z
      .array(z.string().trim().min(1).max(80))
      .max(F02_MAX_SKILLS_AND_KEYWORDS)
      .default([]),
    requiredSkills: z
      .array(z.string().trim().min(1).max(80))
      .max(F02_MAX_SKILLS_AND_KEYWORDS)
      .default([]),
    candidateSkills: z
      .array(z.string().trim().min(1).max(80))
      .max(F02_MAX_SKILLS_AND_KEYWORDS)
      .default([]),
    candidateYearsExperience: z.number().min(0).max(60),
    targetMinYearsExperience: z.number().min(0).max(60),
    candidateSeniority: SeniorityLevelSchema.default("mid"),
    targetSeniority: SeniorityLevelSchema.default("mid"),
    formattingSignals: FormattingSignalsSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const total =
      data.targetKeywords.length + data.requiredSkills.length + data.candidateSkills.length;
    if (total > F02_MAX_SKILLS_AND_KEYWORDS) {
      ctx.addIssue({
        code: "custom",
        path: ["targetKeywords"],
        message: `Combined skills and keywords (${total}) exceeds backpressure limit of ${F02_MAX_SKILLS_AND_KEYWORDS}.`,
      });
    }
  });

export type CreateAtsScoreInput = z.infer<typeof CreateAtsScoreSchema>;

export const UpdateAtsScoreSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    candidateId: z.string().trim().min(1).max(128).optional(),
    jobId: z.string().trim().min(1).max(128).optional(),
    resumeText: z.string().trim().min(20).max(50_000).optional(),
    jobDescriptionText: z.string().trim().min(20).max(50_000).optional(),
    targetKeywords: z
      .array(z.string().trim().min(1).max(80))
      .max(F02_MAX_SKILLS_AND_KEYWORDS)
      .optional(),
    requiredSkills: z
      .array(z.string().trim().min(1).max(80))
      .max(F02_MAX_SKILLS_AND_KEYWORDS)
      .optional(),
    candidateSkills: z
      .array(z.string().trim().min(1).max(80))
      .max(F02_MAX_SKILLS_AND_KEYWORDS)
      .optional(),
    candidateYearsExperience: z.number().min(0).max(60).optional(),
    targetMinYearsExperience: z.number().min(0).max(60).optional(),
    candidateSeniority: SeniorityLevelSchema.optional(),
    targetSeniority: SeniorityLevelSchema.optional(),
    formattingSignals: FormattingSignalsSchema.optional(),
    status: z.enum(["COMPLETED", "DEGRADED", "REVIEWED"]).optional(),
  })
  .superRefine((data, ctx) => {
    const total =
      (data.targetKeywords?.length ?? 0) +
      (data.requiredSkills?.length ?? 0) +
      (data.candidateSkills?.length ?? 0);
    if (total > F02_MAX_SKILLS_AND_KEYWORDS) {
      ctx.addIssue({
        code: "custom",
        path: ["targetKeywords"],
        message: `Combined skills and keywords (${total}) exceeds backpressure limit of ${F02_MAX_SKILLS_AND_KEYWORDS}.`,
      });
    }
  });

export type UpdateAtsScoreInput = z.infer<typeof UpdateAtsScoreSchema>;

export interface AtsScoringPayload {
  readonly candidateId?: string;
  readonly jobId?: string;
  readonly resumeText: string;
  readonly jobDescriptionText: string;
  readonly targetKeywords: readonly string[];
  readonly requiredSkills: readonly string[];
  readonly candidateSkills: readonly string[];
  readonly candidateYearsExperience: number;
  readonly targetMinYearsExperience: number;
  readonly candidateSeniority: SeniorityLevel;
  readonly targetSeniority: SeniorityLevel;
  readonly formattingSignals?: FormattingSignals;
}

export interface AtsFactorBreakdown {
  readonly keywordOverlap: {
    readonly weight: number;
    readonly score: number;
    readonly weightedContribution: number;
    readonly matchedKeywords: readonly string[];
    readonly missingKeywords: readonly string[];
  };
  readonly skillCoverage: {
    readonly weight: number;
    readonly score: number;
    readonly weightedContribution: number;
    readonly matchedSkills: readonly string[];
    readonly missingSkills: readonly string[];
  };
  readonly seniorityAlignment: {
    readonly weight: number;
    readonly score: number;
    readonly weightedContribution: number;
    readonly levelGap: number;
    readonly yearsGap: number;
  };
  readonly formattingHygiene: {
    readonly weight: number;
    readonly score: number;
    readonly weightedContribution: number;
    readonly deductions: readonly string[];
  };
}

export type AtsFitBand = "STRONG_FIT" | "GOOD_FIT" | "MODERATE_FIT" | "WEAK_FIT";

export interface AtsScoreResult {
  readonly overallScore: number;
  readonly fitBand: AtsFitBand;
  readonly cacheFingerprint: string;
  readonly degradedFallbackUsed: boolean;
  readonly executionMode: "full_deterministic" | "degraded_fast_path";
  readonly factors: AtsFactorBreakdown;
  readonly recommendations: readonly string[];
}

export interface F02HandlerDeps {
  readonly repo?: FeatureStateRepository<
    AtsScoreRow,
    { overallScore: number; cacheHit: boolean }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly resilience?: TenantResilienceController;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly auditHmacKey?: Uint8Array;
}

export class AtsBackpressureError extends Error {
  constructor(totalItems: number) {
    super(
      `Combined skills and keywords (${totalItems}) exceeds backpressure limit of ${F02_MAX_SKILLS_AND_KEYWORDS}.`,
    );
    this.name = "AtsBackpressureError";
  }
}

export const defaultF02Resilience = new TenantResilienceController();

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampScore(value: number): number {
  return round2(Math.min(100, Math.max(0, value)));
}

function normalizeTerm(term: string): string {
  return term.trim().toLowerCase().replace(/\s+/g, " ");
}

function dedupeNormalized(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const norm = normalizeTerm(raw);
    if (norm.length > 0 && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function tokenizeText(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*/g) ?? [];
  return new Set(tokens);
}

function extractFallbackKeywords(jobDescriptionText: string): string[] {
  const matches = jobDescriptionText.toLowerCase().match(/[a-z][a-z0-9+#.-]{3,}/g) ?? [];
  const freq = new Map<string, number>();
  for (const word of matches) {
    if (STOP_WORDS.has(word)) continue;
    freq.set(word, (freq.get(word) ?? 0) + 1);
  }
  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 20)
    .map(([word]) => word);
}

function termMatchesResume(term: string, resumeLower: string, resumeTokens: Set<string>): boolean {
  if (resumeTokens.has(term)) return true;
  if (term.includes(" ") || term.includes("+") || term.includes("#") || term.includes(".")) {
    return resumeLower.includes(term);
  }
  return false;
}

function inferFormattingSignals(resumeText: string): FormattingSignals {
  const words = resumeText.trim().split(/\s+/).filter(Boolean);
  const lines = resumeText.split(/\r?\n/);
  const bulletLines = lines.filter((line) => /^\s*([-*•]|\d+\.)\s+/.test(line));
  const quantifiedBullets = bulletLines.filter((line) =>
    /(\d+%|\$\d+|\d+x|\b\d{2,}\b)/i.test(line),
  );
  const lower = resumeText.toLowerCase();
  const hasStandardHeadings =
    /(experience|education|skills|summary|projects)/i.test(lower);
  const usesTablesOrColumns = /\|\s*[^|\n]+\s*\|/.test(resumeText);
  const hasContactInfo =
    /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(resumeText) ||
    /\+?\d[\d\s().-]{7,}\d/.test(resumeText) ||
    /linkedin\.com|github\.com/i.test(lower);

  return {
    hasStandardHeadings,
    usesTablesOrColumns,
    hasContactInfo,
    wordCount: Math.max(1, words.length),
    bulletCount: bulletLines.length,
    quantifiedBulletCount: quantifiedBullets.length,
  };
}

function classifyFitBand(score: number): AtsFitBand {
  if (score >= 85) return "STRONG_FIT";
  if (score >= 70) return "GOOD_FIT";
  if (score >= 50) return "MODERATE_FIT";
  return "WEAK_FIT";
}

function extractScoringPayload(input: CreateAtsScoreInput): AtsScoringPayload {
  return {
    ...(input.candidateId !== undefined ? { candidateId: input.candidateId } : {}),
    ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
    resumeText: input.resumeText,
    jobDescriptionText: input.jobDescriptionText,
    targetKeywords: input.targetKeywords,
    requiredSkills: input.requiredSkills,
    candidateSkills: input.candidateSkills,
    candidateYearsExperience: input.candidateYearsExperience,
    targetMinYearsExperience: input.targetMinYearsExperience,
    candidateSeniority: input.candidateSeniority,
    targetSeniority: input.targetSeniority,
    ...(input.formattingSignals !== undefined
      ? { formattingSignals: input.formattingSignals }
      : {}),
  };
}

/**
 * Pure deterministic Multi-Factor ATS Fit Scorer engine.
 * Factors:
 *  - Weighted keyword overlap (40%)
 *  - Skill coverage (30%)
 *  - Experience & seniority alignment (20%)
 *  - Formatting & readability hygiene (10%)
 */
export function computeAtsFitScore(
  payload: AtsScoringPayload,
  options: { readonly degraded?: boolean } = {},
): AtsScoreResult {
  const totalTerms =
    payload.targetKeywords.length +
    payload.requiredSkills.length +
    payload.candidateSkills.length;
  if (totalTerms > F02_MAX_SKILLS_AND_KEYWORDS) {
    throw new AtsBackpressureError(totalTerms);
  }

  const degraded = options.degraded === true;
  const cacheFingerprint = computePayloadHash(payload);

  const normalizedKeywords = dedupeNormalized(payload.targetKeywords);
  const normalizedRequiredSkills = dedupeNormalized(payload.requiredSkills);
  const normalizedCandidateSkills = dedupeNormalized(payload.candidateSkills);
  const candidateSkillSet = new Set(normalizedCandidateSkills);

  const resumeLower = payload.resumeText.toLowerCase();
  const resumeTokens = degraded ? new Set<string>() : tokenizeText(payload.resumeText);

  // 1. Weighted Keyword Overlap (40%)
  const effectiveKeywords =
    normalizedKeywords.length > 0
      ? normalizedKeywords
      : degraded
        ? normalizedRequiredSkills.slice(0, 15)
        : extractFallbackKeywords(payload.jobDescriptionText);

  const matchedKeywords: string[] = [];
  const missingKeywords: string[] = [];
  let keywordScore = 100;

  if (effectiveKeywords.length > 0) {
    const priorityCutoff = Math.ceil(effectiveKeywords.length / 2);
    let matchedWeight = 0;
    let totalWeight = 0;

    for (let i = 0; i < effectiveKeywords.length; i += 1) {
      const kw = effectiveKeywords[i];
      const weight = i < priorityCutoff ? 1.25 : 1.0;
      totalWeight += weight;

      const matched = degraded
        ? candidateSkillSet.has(kw) || resumeLower.includes(kw)
        : candidateSkillSet.has(kw) || termMatchesResume(kw, resumeLower, resumeTokens);

      if (matched) {
        matchedWeight += weight;
        matchedKeywords.push(kw);
      } else {
        missingKeywords.push(kw);
      }
    }
    keywordScore = clampScore((matchedWeight / totalWeight) * 100);
  } else {
    keywordScore = 50;
  }

  // 2. Skill Coverage (30%)
  const matchedSkills: string[] = [];
  const missingSkills: string[] = [];
  let skillScore = 100;

  if (normalizedRequiredSkills.length > 0) {
    for (const skill of normalizedRequiredSkills) {
      const hasSkill = degraded
        ? candidateSkillSet.has(skill) || resumeLower.includes(skill)
        : candidateSkillSet.has(skill) || termMatchesResume(skill, resumeLower, resumeTokens);
      if (hasSkill) {
        matchedSkills.push(skill);
      } else {
        missingSkills.push(skill);
      }
    }
    skillScore = clampScore((matchedSkills.length / normalizedRequiredSkills.length) * 100);
  } else {
    skillScore = normalizedCandidateSkills.length > 0 ? 85 : 50;
  }

  // 3. Experience & Seniority Alignment (20%)
  const candidateRank = SENIORITY_RANK[payload.candidateSeniority];
  const targetRank = SENIORITY_RANK[payload.targetSeniority];
  const levelGap = candidateRank - targetRank;
  const absLevelGap = Math.abs(levelGap);

  let levelScore = 100;
  if (levelGap === 0) {
    levelScore = 100;
  } else if (levelGap === 1) {
    levelScore = 95;
  } else if (levelGap === -1) {
    levelScore = 75;
  } else if (absLevelGap === 2) {
    levelScore = 50;
  } else {
    levelScore = 25;
  }

  const yearsGap = round2(payload.candidateYearsExperience - payload.targetMinYearsExperience);
  let yearsScore = 100;
  if (payload.targetMinYearsExperience > 0) {
    if (payload.candidateYearsExperience >= payload.targetMinYearsExperience) {
      yearsScore =
        payload.candidateYearsExperience > payload.targetMinYearsExperience * 2.5 + 5 ? 92 : 100;
    } else {
      yearsScore = clampScore(
        (payload.candidateYearsExperience / payload.targetMinYearsExperience) * 100,
      );
    }
  }
  const seniorityScore = clampScore(levelScore * 0.5 + yearsScore * 0.5);

  // 4. Formatting / Readability Hygiene (10%)
  const deductions: string[] = [];
  let formattingScore = 100;

  if (degraded && !payload.formattingSignals) {
    const approxWords = payload.resumeText.trim().split(/\s+/).length;
    if (approxWords < 120) {
      formattingScore -= 20;
      deductions.push("Resume text is unusually short for full ATS parsing.");
    } else if (approxWords > 1800) {
      formattingScore -= 15;
      deductions.push("Resume text exceeds typical concise ATS length.");
    }
  } else {
    const signals = payload.formattingSignals ?? inferFormattingSignals(payload.resumeText);
    if (!signals.hasStandardHeadings) {
      formattingScore -= 20;
      deductions.push("Add standard ATS headings (Experience, Skills, Education).");
    }
    if (signals.usesTablesOrColumns) {
      formattingScore -= 25;
      deductions.push("Replace tables or multi-column layouts with single-column text.");
    }
    if (!signals.hasContactInfo) {
      formattingScore -= 15;
      deductions.push("Include clear contact details (email, phone, or profile link).");
    }
    if (signals.wordCount < 150) {
      formattingScore -= 20;
      deductions.push("Expand resume detail to at least 300 words.");
    } else if (signals.wordCount < 300) {
      formattingScore -= 10;
      deductions.push("Resume is slightly brief; target 300-1200 words.");
    } else if (signals.wordCount > 1500) {
      formattingScore -= 15;
      deductions.push("Trim resume length below 1500 words for ATS readability.");
    }
    if (
      signals.bulletCount > 0 &&
      signals.quantifiedBulletCount / signals.bulletCount < 0.2
    ) {
      formattingScore -= 15;
      deductions.push("Quantify at least 20% of bullet points with measurable outcomes.");
    }
  }
  formattingScore = clampScore(formattingScore);

  const keywordContribution = round2(keywordScore * F02_WEIGHTS.keywordOverlap);
  const skillContribution = round2(skillScore * F02_WEIGHTS.skillCoverage);
  const seniorityContribution = round2(seniorityScore * F02_WEIGHTS.seniorityAlignment);
  const formattingContribution = round2(formattingScore * F02_WEIGHTS.formattingHygiene);

  const overallScore = clampScore(
    keywordContribution + skillContribution + seniorityContribution + formattingContribution,
  );

  const recommendations: string[] = [];
  if (missingKeywords.length > 0) {
    recommendations.push(
      `Incorporate high-priority missing keywords: ${missingKeywords.slice(0, 5).join(", ")}.`,
    );
  }
  if (missingSkills.length > 0) {
    recommendations.push(
      `Highlight or address missing required skills: ${missingSkills.slice(0, 5).join(", ")}.`,
    );
  }
  if (levelGap < 0 || yearsGap < 0) {
    recommendations.push(
      "Emphasize leadership scope and high-impact projects to bridge seniority/experience gaps.",
    );
  }
  for (const d of deductions.slice(0, 2)) {
    recommendations.push(d);
  }

  return {
    overallScore,
    fitBand: classifyFitBand(overallScore),
    cacheFingerprint,
    degradedFallbackUsed: degraded,
    executionMode: degraded ? "degraded_fast_path" : "full_deterministic",
    factors: {
      keywordOverlap: {
        weight: F02_WEIGHTS.keywordOverlap,
        score: keywordScore,
        weightedContribution: keywordContribution,
        matchedKeywords,
        missingKeywords,
      },
      skillCoverage: {
        weight: F02_WEIGHTS.skillCoverage,
        score: skillScore,
        weightedContribution: skillContribution,
        matchedSkills,
        missingSkills,
      },
      seniorityAlignment: {
        weight: F02_WEIGHTS.seniorityAlignment,
        score: seniorityScore,
        weightedContribution: seniorityContribution,
        levelGap,
        yearsGap,
      },
      formattingHygiene: {
        weight: F02_WEIGHTS.formattingHygiene,
        score: formattingScore,
        weightedContribution: formattingContribution,
        deductions,
      },
    },
    recommendations,
  };
}

interface ResolvedF02Deps {
  readonly repo: FeatureStateRepository<
    AtsScoreRow,
    { overallScore: number; cacheHit: boolean }
  >;
  readonly usageLedger: ProdUsageLedgerRepository;
  readonly resilience: TenantResilienceController;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly auditHmacKey?: Uint8Array;
}

function resolveDeps(deps?: F02HandlerDeps): ResolvedF02Deps {
  return {
    repo: deps?.repo ?? new PrismaAtsFitScorerRepository(),
    usageLedger: deps?.usageLedger ?? new PrismaUsageLedgerRepository(),
    resilience: deps?.resilience ?? defaultF02Resilience,
    authDeps: deps?.authDeps,
    auditHmacKey: deps?.auditHmacKey,
  };
}

function serializeRow(row: AtsScoreRow): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    idempotencyKey: row.idempotencyKey,
    payloadHash: row.payloadHash,
    status: row.status,
    version: row.version,
    overallScore: row.overallScore,
    cacheHit: row.cacheHit,
    payload: row.payloadJson,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function parseJsonBody(
  request: Request,
): Promise<{ readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly response: NextResponse }> {
  try {
    const body: unknown = await request.json();
    return { ok: true, body };
  } catch {
    return {
      ok: false,
      response: jsonNoStore(
        { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
        400,
      ),
    };
  }
}

function rateLimitResponse(): NextResponse {
  return jsonNoStore(
    {
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message: "Tenant rate limit exceeded. Please retry shortly.",
      },
    },
    429,
    { "Retry-After": "1" },
  );
}

export async function handleF02List(
  request: Request,
  deps?: F02HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const resolved = resolveDeps(deps);

  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: resolved.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!resolved.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return rateLimitResponse();
  }

  const url = new URL(request.url);
  const rawLimit = url.searchParams.get("limit");
  let limit = 50;
  if (rawLimit !== null) {
    const parsedLimit = Number(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      return jsonNoStore(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Query parameter 'limit' must be an integer between 1 and 100.",
          },
        },
        400,
      );
    }
    limit = parsedLimit;
  }

  const rows = await resolved.repo.list(auth.principal.tenantId, limit);
  return jsonNoStore(
    {
      items: rows.map(serializeRow),
      count: rows.length,
      meta: {
        featureCode: F02_FEATURE_CODE,
        latencyMs: measureLatencyMs(startMs),
      },
    },
    200,
  );
}

export async function handleF02Create(
  request: Request,
  deps?: F02HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const resolved = resolveDeps(deps);

  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: resolved.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!resolved.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return rateLimitResponse();
  }

  const parsedJson = await parseJsonBody(request);
  if (!parsedJson.ok) return parsedJson.response;

  const validated = CreateAtsScoreSchema.safeParse(parsedJson.body);
  if (!validated.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid ATS fit score request payload.",
          issues: validated.error.issues,
        },
      },
      400,
    );
  }

  const scoringPayload = extractScoringPayload(validated.data);
  const payloadHash = computePayloadHash(scoringPayload);
  const headerIdemKey = request.headers.get("idempotency-key")?.trim();
  const idempotencyKey =
    headerIdemKey && headerIdemKey.length > 0
      ? headerIdemKey
      : (validated.data.idempotencyKey ?? payloadHash);

  const existing = await resolved.repo.findByIdempotencyKey(
    auth.principal.tenantId,
    idempotencyKey,
  );
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already exists with a different payload.",
          },
        },
        409,
      );
    }
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Resource associated with this idempotency key has been deleted.",
          },
        },
        404,
      );
    }
    return jsonNoStore(
      {
        data: serializeRow(existing),
        idempotentReplay: true,
        meta: {
          featureCode: F02_FEATURE_CODE,
          latencyMs: measureLatencyMs(startMs),
          degradedFallbackUsed: existing.degradedFallbackUsed,
          cacheHit: existing.cacheHit,
        },
      },
      200,
    );
  }

  const degraded = resolved.resilience.isDegraded(auth.principal.tenantId);
  const scoreResult = computeAtsFitScore(scoringPayload, { degraded });
  const recentRows = await resolved.repo.list(auth.principal.tenantId, 25);
  const cacheHit = recentRows.some((row) => row.payloadHash === payloadHash);
  const status = degraded ? "DEGRADED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    "GENESIS",
    auth.principal.tenantId,
    status,
    payloadHash,
    resolved.auditHmacKey,
  );

  const created = await resolved.repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    payloadJson: scoringPayload as unknown as Prisma.InputJsonValue,
    resultJson: scoreResult as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
    overallScore: scoreResult.overallScore,
    cacheHit,
  });

  await resolved.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F02_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: degraded ? 1 : 2,
  });

  const event: CloudEventEnvelope<Record<string, unknown>> = buildCloudEvent(
    F02_CLOUDEVENT_TYPE,
    F02_CLOUDEVENT_SOURCE,
    created.id,
    {
      action: "SCORED",
      tenantId: auth.principal.tenantId,
      resourceId: created.id,
      overallScore: scoreResult.overallScore,
      fitBand: scoreResult.fitBand,
      cacheHit,
      degradedFallbackUsed: degraded,
      auditChecksum,
    },
  );

  return jsonNoStore(
    {
      data: serializeRow(created),
      idempotentReplay: false,
      event,
      meta: {
        featureCode: F02_FEATURE_CODE,
        latencyMs: measureLatencyMs(startMs),
        degradedFallbackUsed: degraded,
        cacheHit,
      },
    },
    201,
  );
}

export async function handleF02Get(
  request: Request,
  id: string,
  deps?: F02HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const resolved = resolveDeps(deps);

  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: resolved.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!resolved.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return rateLimitResponse();
  }

  const trimmedId = id.trim();
  if (trimmedId.length === 0) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Resource id is required." } },
      400,
    );
  }

  const row = await resolved.repo.findById(auth.principal.tenantId, trimmedId);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ATS fit score run not found." } },
      404,
    );
  }

  return jsonNoStore(
    {
      data: serializeRow(row),
      meta: {
        featureCode: F02_FEATURE_CODE,
        latencyMs: measureLatencyMs(startMs),
      },
    },
    200,
  );
}

export async function handleF02Patch(
  request: Request,
  id: string,
  deps?: F02HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const resolved = resolveDeps(deps);

  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: resolved.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!resolved.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return rateLimitResponse();
  }

  const parsedJson = await parseJsonBody(request);
  if (!parsedJson.ok) return parsedJson.response;

  const validated = UpdateAtsScoreSchema.safeParse(parsedJson.body);
  if (!validated.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid ATS fit score update payload.",
          issues: validated.error.issues,
        },
      },
      400,
    );
  }

  const trimmedId = id.trim();
  const existing = await resolved.repo.findById(auth.principal.tenantId, trimmedId);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ATS fit score run not found." } },
      404,
    );
  }

  if (existing.version !== validated.data.expectedVersion) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic concurrency conflict: expectedVersion does not match current version.",
          expectedVersion: validated.data.expectedVersion,
          currentVersion: existing.version,
        },
      },
      409,
    );
  }

  const prevPayloadParsed = CreateAtsScoreSchema.safeParse(existing.payloadJson);
  if (!prevPayloadParsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "CORRUPT_STATE",
          message: "Stored ATS payload could not be parsed for update.",
        },
      },
      500,
    );
  }

  const prev = extractScoringPayload(prevPayloadParsed.data);
  const patch = validated.data;
  const mergedPayload: AtsScoringPayload = {
    ...(patch.candidateId !== undefined
      ? { candidateId: patch.candidateId }
      : prev.candidateId !== undefined
        ? { candidateId: prev.candidateId }
        : {}),
    ...(patch.jobId !== undefined
      ? { jobId: patch.jobId }
      : prev.jobId !== undefined
        ? { jobId: prev.jobId }
        : {}),
    resumeText: patch.resumeText ?? prev.resumeText,
    jobDescriptionText: patch.jobDescriptionText ?? prev.jobDescriptionText,
    targetKeywords: patch.targetKeywords ?? prev.targetKeywords,
    requiredSkills: patch.requiredSkills ?? prev.requiredSkills,
    candidateSkills: patch.candidateSkills ?? prev.candidateSkills,
    candidateYearsExperience: patch.candidateYearsExperience ?? prev.candidateYearsExperience,
    targetMinYearsExperience: patch.targetMinYearsExperience ?? prev.targetMinYearsExperience,
    candidateSeniority: patch.candidateSeniority ?? prev.candidateSeniority,
    targetSeniority: patch.targetSeniority ?? prev.targetSeniority,
    ...(patch.formattingSignals !== undefined
      ? { formattingSignals: patch.formattingSignals }
      : prev.formattingSignals !== undefined
        ? { formattingSignals: prev.formattingSignals }
        : {}),
  };

  const mergedTotalTerms =
    mergedPayload.targetKeywords.length +
    mergedPayload.requiredSkills.length +
    mergedPayload.candidateSkills.length;
  if (mergedTotalTerms > F02_MAX_SKILLS_AND_KEYWORDS) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: `Combined skills and keywords (${mergedTotalTerms}) exceeds backpressure limit of ${F02_MAX_SKILLS_AND_KEYWORDS}.`,
        },
      },
      400,
    );
  }

  const payloadHash = computePayloadHash(mergedPayload);
  const degraded = resolved.resilience.isDegraded(auth.principal.tenantId);
  const scoreResult = computeAtsFitScore(mergedPayload, { degraded });
  const nextStatus = patch.status ?? (degraded ? "DEGRADED" : "COMPLETED");
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    payloadHash,
    resolved.auditHmacKey,
  );

  const updated = await resolved.repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id: trimmedId,
    expectedVersion: patch.expectedVersion,
    status: nextStatus,
    payloadHash,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
    resultJson: scoreResult as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
    overallScore: scoreResult.overallScore,
    cacheHit: payloadHash === existing.payloadHash,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic concurrency conflict during update.",
        },
      },
      409,
    );
  }

  await resolved.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F02_FEATURE_CODE,
    resourceId: updated.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event: CloudEventEnvelope<Record<string, unknown>> = buildCloudEvent(
    F02_CLOUDEVENT_TYPE,
    F02_CLOUDEVENT_SOURCE,
    updated.id,
    {
      action: "RESCORED",
      tenantId: auth.principal.tenantId,
      resourceId: updated.id,
      version: updated.version,
      overallScore: scoreResult.overallScore,
      fitBand: scoreResult.fitBand,
      degradedFallbackUsed: degraded,
      auditChecksum,
    },
  );

  return jsonNoStore(
    {
      data: serializeRow(updated),
      event,
      meta: {
        featureCode: F02_FEATURE_CODE,
        latencyMs: measureLatencyMs(startMs),
        degradedFallbackUsed: degraded,
      },
    },
    200,
  );
}

export async function handleF02Delete(
  request: Request,
  id: string,
  deps?: F02HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const resolved = resolveDeps(deps);

  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: DELETE_ROLES,
    deps: resolved.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!resolved.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return rateLimitResponse();
  }

  const trimmedId = id.trim();
  const deleted = await resolved.repo.softDelete(auth.principal.tenantId, trimmedId);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ATS fit score run not found." } },
      404,
    );
  }

  const event: CloudEventEnvelope<Record<string, unknown>> = buildCloudEvent(
    F02_CLOUDEVENT_TYPE,
    F02_CLOUDEVENT_SOURCE,
    trimmedId,
    {
      action: "ARCHIVED",
      tenantId: auth.principal.tenantId,
      resourceId: trimmedId,
      actorId: auth.principal.actorId,
    },
  );

  return jsonNoStore(
    {
      deleted: true,
      id: trimmedId,
      status: "ARCHIVED",
      event,
      meta: {
        featureCode: F02_FEATURE_CODE,
        latencyMs: measureLatencyMs(startMs),
      },
    },
    200,
  );
}

export async function handleF02Stream(
  request: Request,
  id: string,
  deps?: F02HandlerDeps,
): Promise<Response> {
  const startMs = performance.now();
  const resolved = resolveDeps(deps);

  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: resolved.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!resolved.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return rateLimitResponse();
  }

  const trimmedId = id.trim();
  const row = await resolved.repo.findById(auth.principal.tenantId, trimmedId);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ATS fit score run not found." } },
      404,
    );
  }

  const events: CloudEventEnvelope<Record<string, unknown>>[] = [
    buildCloudEvent(F02_CLOUDEVENT_TYPE, F02_CLOUDEVENT_SOURCE, row.id, {
      stage: "snapshot",
      resourceId: row.id,
      tenantId: row.tenantId,
      version: row.version,
      status: row.status,
      overallScore: row.overallScore,
      cacheHit: row.cacheHit,
      degradedFallbackUsed: row.degradedFallbackUsed,
      auditChecksum: row.auditChecksum,
    }),
    buildCloudEvent(F02_CLOUDEVENT_TYPE, F02_CLOUDEVENT_SOURCE, row.id, {
      stage: "factor_breakdown",
      resourceId: row.id,
      result: row.resultJson,
    }),
    buildCloudEvent(F02_CLOUDEVENT_TYPE, F02_CLOUDEVENT_SOURCE, row.id, {
      stage: "complete",
      resourceId: row.id,
      latencyMs: measureLatencyMs(startMs),
    }),
  ];

  return createSseResponse(events);
}
