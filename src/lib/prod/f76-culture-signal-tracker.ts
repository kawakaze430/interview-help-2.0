import "server-only";

import { z } from "zod";
import { sha256Hex, canonicalJson } from "./batch01-kernel";
import { prisma } from "@/lib/prisma";
import { PrismaCultureSignalMatrixRepository, type CultureSignalMatrixRow } from "./batch16-repositories";
import { practice } from "./practice";

export const F76_FEATURE_CODE = "R06-F76";
export const F76_EVENT_TYPE = "com.vitatalent.r06.reverse_interview_culture_signal_tracker.v1";
export const F76_EVENT_SOURCE = "/api/v2/prod/culture-signal-tracker";

export const SignalTypeSchema = z.enum(["GREEN", "YELLOW", "RED"]);

export const InterviewerResponseSchema = z
  .object({
    interviewedOn: z.string().date().optional(),
    question: z.string().trim().min(2).max(500),
    answer: z.string().trim().min(1).max(2000),
    signal: SignalTypeSchema,
  })
  .strict();

export const CompanyCultureInputSchema = z
  .object({
    companyName: z.string().trim().min(1).max(120),
    interviewerResponses: z.array(InterviewerResponseSchema).min(1).max(50),
  })
  .strict();

export const CreateCultureMatrixSchema = z
  .object({
    consentRecordedAt: z.string().datetime().optional(),
    companies: z.array(CompanyCultureInputSchema).min(1).max(5).refine(companies =>
      new Set(companies.map(c => c.companyName.normalize("NFKC").replace(/\s+/g, " ").toLowerCase())).size === companies.length,
    "Each company must be distinct."),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export type SignalType = z.infer<typeof SignalTypeSchema>;
export type CreateCultureMatrixInput = z.infer<typeof CreateCultureMatrixSchema>;
export type CompanyCultureInput = z.infer<typeof CompanyCultureInputSchema>;

export interface RankedCompanyCultureScore {
  readonly rank: number;
  readonly companyName: string;
  readonly responseCount: number;
  readonly greenCount: number;
  readonly yellowCount: number;
  readonly redCount: number;
  readonly cultureScorePct: number;
  readonly riskLevel: "LOW" | "MODERATE" | "HIGH";
}

export interface CultureSignalMatrixResult {
  readonly companyCount: number;
  readonly topCultureScorePct: number;
  readonly topCompanyName: string;
  readonly totalGreenFlags: number;
  readonly totalYellowFlags: number;
  readonly totalRedFlags: number;
  readonly rankedCompanies: readonly RankedCompanyCultureScore[];
  readonly matrixDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export function computeCultureSignalMatrix(
  companies: readonly CompanyCultureInput[],
  degraded: boolean,
): CultureSignalMatrixResult {
  let totalGreenFlags = 0;
  let totalYellowFlags = 0;
  let totalRedFlags = 0;

  const scored = companies.map((company) => {
    let greenCount = 0;
    let yellowCount = 0;
    let redCount = 0;

    for (const resp of company.interviewerResponses) {
      if (resp.signal === "GREEN") greenCount += 1;
      else if (resp.signal === "YELLOW") yellowCount += 1;
      else redCount += 1;
    }

    totalGreenFlags += greenCount;
    totalYellowFlags += yellowCount;
    totalRedFlags += redCount;

    const responseCount = company.interviewerResponses.length;
    const rawScore = ((greenCount * 100 + yellowCount * 50) / responseCount);
    const cultureScorePct = Math.round(rawScore * 100) / 100;

    const riskLevel: "LOW" | "MODERATE" | "HIGH" =
      redCount >= 2 || cultureScorePct < 40
        ? "HIGH"
        : redCount === 1 || cultureScorePct < 70
          ? "MODERATE"
          : "LOW";

    return {
      companyName: company.companyName,
      responseCount,
      greenCount,
      yellowCount,
      redCount,
      cultureScorePct,
      riskLevel,
    };
  });

  scored.sort((a, b) => {
    if (b.cultureScorePct !== a.cultureScorePct) return b.cultureScorePct - a.cultureScorePct;
    if (b.greenCount !== a.greenCount) return b.greenCount - a.greenCount;
    if (a.redCount !== b.redCount) return a.redCount - b.redCount;
    return a.companyName.localeCompare(b.companyName);
  });

  const rankedCompanies: RankedCompanyCultureScore[] = scored.map((entry, idx) => ({
    rank: idx + 1,
    ...entry,
  }));

  const top = rankedCompanies[0];
  const matrixDigestSha256 = sha256Hex(canonicalJson({ companies, rankedCompanies }));

  return {
    companyCount: rankedCompanies.length,
    topCultureScorePct: top.cultureScorePct,
    topCompanyName: top.companyName,
    totalGreenFlags,
    totalYellowFlags,
    totalRedFlags,
    rankedCompanies,
    matrixDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<CultureSignalMatrixRow, { readonly companyCount: number; readonly topCultureScorePct: number }, z.infer<typeof CreateCultureMatrixSchema>>({
  feature: F76_FEATURE_CODE,
  source: F76_EVENT_SOURCE,
  event: F76_EVENT_TYPE,
  schema: CreateCultureMatrixSchema,
  states: ["REVIEWED"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaCultureSignalMatrixRepository(),
  history: (scope, take, before) => prisma.prodCultureSignalMatrix.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const result = computeCultureSignalMatrix(input.companies, degraded);
    const status = degraded ? "DEGRADED_FALLBACK" : "ANALYZED";
    return { result, status, units: 1, fields: {
      companyCount: result.companyCount,
      topCultureScorePct: result.topCultureScorePct,
    } };
  },
});

export const {
  list: handleF76List, create: handleF76Create, get: handleF76Get,
  patch: handleF76Patch, archive: handleF76Delete, stream: handleF76Stream,
} = handlers;
