"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";

export type FeatureKey = "f01" | "f02" | "f03" | "f04" | "f05" | "f06" | "f07" | "f08" | "f09" | "f10" | "f11" | "f12" | "f13" | "f14" | "f15" | "f16" | "f17" | "f18" | "f19" | "f20" | "f21" | "f22" | "f23" | "f24" | "f25" | "f26" | "f27" | "f28" | "f29" | "f30" | "f31" | "f32" | "f33" | "f34" | "f35" | "f36" | "f37" | "f38" | "f39" | "f40" | "f41" | "f42" | "f43" | "f44" | "f45" | "f46" | "f47" | "f48" | "f49" | "f50" | "f51" | "f52" | "f53" | "f54" | "f55" | "f56" | "f57" | "f58" | "f59" | "f60" | "f61" | "f62" | "f63" | "f64" | "f65" | "f66" | "f67" | "f68" | "f69" | "f70" | "f71" | "f72" | "f73" | "f74" | "f75" | "f76" | "f77" | "f78" | "f79" | "f80";

interface FeatureTab {
  readonly key: FeatureKey;
  readonly code: string;
  readonly label: string;
  readonly endpoint: string;
  readonly page?: string;
  readonly defaultTitle: string;
}

export const BATCH01_TABS: readonly FeatureTab[] = [
  {
    key: "f01",
    code: "R06-F01",
    label: "Resume Tailoring",
    endpoint: "/api/v2/prod/resume-tailoring",
    defaultTitle: "Staff Backend Engineer",
  },
  {
    key: "f02",
    code: "R06-F02",
    label: "ATS Fit Scorer",
    endpoint: "/api/v2/prod/ats-scorer",
    defaultTitle: "Senior Platform Engineer",
  },
  {
    key: "f03",
    code: "R06-F03",
    label: "Gmail Classifier",
    endpoint: "/api/v2/prod/gmail-classifier",
    defaultTitle: "Technical interview invitation",
  },
  {
    key: "f04",
    code: "R06-F04",
    label: "Offer Modeler",
    endpoint: "/api/v2/prod/offer-modeler",
    defaultTitle: "Acme Cloud Staff Offer",
  },
  {
    key: "f05",
    code: "R06-F05",
    label: "Company Dossiers",
    endpoint: "/api/v2/prod/company-dossiers",
    defaultTitle: "acme-cloud",
  },
  {
    key: "f06",
    code: "R06-F06",
    label: "Job Clipper",
    endpoint: "/api/v2/prod/job-clipper",
    defaultTitle: "Staff Distributed Systems Engineer",
  },
  {
    key: "f07",
    code: "R06-F07",
    label: "Funnel Analytics",
    endpoint: "/api/v2/prod/funnel-analytics",
    defaultTitle: "Q1 Engineering Funnel",
  },
  {
    key: "f08",
    code: "R06-F08",
    label: "Coach Review",
    endpoint: "/api/v2/prod/coach-review",
    defaultTitle: "Staff Loop Rubric Review",
  },
  {
    key: "f09",
    code: "R06-F09",
    label: "ReBAC Isolation",
    endpoint: "/api/v2/prod/rebac-isolation",
    defaultTitle: "dossier:resume-1",
  },
  {
    key: "f10",
    code: "R06-F10",
    label: "AI Router & DLP",
    endpoint: "/api/v2/prod/ai-router-dlp",
    defaultTitle: "Summarize interview notes safely",
  },
  {
    key: "f11",
    code: "R06-F11",
    label: "Telemetry SLO",
    endpoint: "/api/v2/prod/telemetry-slo",
    defaultTitle: "dossier-api",
  },
  {
    key: "f12",
    code: "R06-F12",
    label: "MCP Gateway",
    endpoint: "/api/v2/prod/mcp-gateway",
    defaultTitle: "dossier.score_resume",
  },
  {
    key: "f13",
    code: "R06-F13",
    label: "CloudEvents Bus",
    endpoint: "/api/v2/prod/cloudevents-bridge",
    defaultTitle: "com.vitatalent.r06.offer.created",
  },
  {
    key: "f14",
    code: "R06-F14",
    label: "Hybrid Search",
    endpoint: "/api/v2/prod/hybrid-search",
    defaultTitle: "staff distributed systems typescript",
  },
  {
    key: "f15",
    code: "R06-F15",
    label: "CI Quality Suite",
    endpoint: "/api/v2/prod/ci-suite",
    defaultTitle: "ci-main-gate",
  },
  {
    key: "f16",
    code: "R06-F16",
    label: "OpenAPI SDK v1",
    endpoint: "/api/v2/prod/openapi-sdk",
    defaultTitle: "dossiers:read",
  },
  {
    key: "f17",
    code: "R06-F17",
    label: "Storage Partition",
    endpoint: "/api/v2/prod/storage-partitioning",
    defaultTitle: "dossiers_2026_12",
  },
  {
    key: "f18",
    code: "R06-F18",
    label: "E2EE Vault",
    endpoint: "/api/v2/prod/e2ee-vault",
    defaultTitle: "vault:salary-notes",
  },
  {
    key: "f19",
    code: "R06-F19",
    label: "Onboarding Import",
    endpoint: "/api/v2/prod/onboarding-importer",
    defaultTitle: "star-bank-csv",
  },
  {
    key: "f20",
    code: "R06-F20",
    label: "Billing & Metering",
    endpoint: "/api/v2/prod/billing-metering",
    defaultTitle: "PRO",
  },
  {
    key: "f21",
    code: "R06-F21",
    label: "Edge Caching",
    endpoint: "/api/v2/prod/edge-caching",
    defaultTitle: "dossier-edge-v1",
  },
  {
    key: "f22",
    code: "R06-F22",
    label: "CRDT Collab",
    endpoint: "/api/v2/prod/crdt-collab",
    defaultTitle: "doc:staff-prep-1",
  },
  {
    key: "f23",
    code: "R06-F23",
    label: "Embedded BI",
    endpoint: "/api/v2/prod/embedded-bi",
    defaultTitle: "exec-funnel-q4",
  },
  {
    key: "f24",
    code: "R06-F24",
    label: "PDF Export",
    endpoint: "/api/v2/prod/pdf-export",
    defaultTitle: "executive-dossier-v1",
  },
  {
    key: "f25",
    code: "R06-F25",
    label: "Feature Flags",
    endpoint: "/api/v2/prod/feature-flags",
    defaultTitle: "voice-coach-v2",
  },
  {
    key: "f26",
    code: "R06-F26",
    label: "Email Edge",
    endpoint: "/api/v2/prod/email-edge",
    defaultTitle: "mail.vitatalent.io",
  },
  {
    key: "f27",
    code: "R06-F27",
    label: "SSO & SCIM",
    endpoint: "/api/v2/prod/sso-scim",
    defaultTitle: "SAML_2_0",
  },
  {
    key: "f28",
    code: "R06-F28",
    label: "LightRAG Graph",
    endpoint: "/api/v2/prod/lightrag-graph",
    defaultTitle: "career-graph-v1",
  },
  {
    key: "f29",
    code: "R06-F29",
    label: "Multilingual Voice",
    endpoint: "/api/v2/prod/multilingual-voice",
    defaultTitle: "en-US",
  },
  {
    key: "f30",
    code: "R06-F30",
    label: "Neural OCR",
    endpoint: "/api/v2/prod/neural-ocr",
    defaultTitle: "resume-scan.pdf",
  },
  {
    key: "f31",
    code: "R06-F31",
    label: "Sovereign Helm",
    endpoint: "/api/v2/prod/sovereign-deploy",
    defaultTitle: "2.4.0",
  },
  {
    key: "f32",
    code: "R06-F32",
    label: "Plugin Runtime",
    endpoint: "/api/v2/prod/plugin-runtime",
    defaultTitle: "ats-keyword-enricher",
  },
  {
    key: "f33",
    code: "R06-F33",
    label: "i18n & RTL Pack",
    endpoint: "/api/v2/prod/i18n-rtl-pack",
    defaultTitle: "ar-SA",
  },
  {
    key: "f34",
    code: "R06-F34",
    label: "Offline PWA",
    endpoint: "/api/v2/prod/offline-pwa",
    defaultTitle: "device-iphone-16",
  },
  {
    key: "f35",
    code: "R06-F35",
    label: "Autonomous Agent v2",
    endpoint: "/api/v2/prod/autonomous-agent-v2",
    defaultTitle: "career-optimizer-v2",
  },
  {
    key: "f36",
    code: "R06-F36",
    label: "Multi-Region Geo",
    endpoint: "/api/v2/prod/multi-region",
    defaultTitle: "us-east-1",
  },
  {
    key: "f37",
    code: "R06-F37",
    label: "Federated Sharing",
    endpoint: "/api/v2/prod/federated-sharing",
    defaultTitle: "org.partner-university",
  },
  {
    key: "f38",
    code: "R06-F38",
    label: "Standalone Web",
    endpoint: "/api/v2/prod/standalone-web",
    defaultTitle: "dossier-main",
  },
  {
    key: "f39",
    code: "R06-F39",
    label: "Standalone Desktop",
    endpoint: "/api/v2/prod/standalone-desktop",
    defaultTitle: "macbook-pro-m4",
  },
  {
    key: "f40",
    code: "R06-F40",
    label: "Platform Integration",
    endpoint: "/api/v2/prod/platform-integration",
    defaultTitle: "p7-vitatalent-health-cloud",
  },
  {
    key: "f41",
    code: "R06-F41",
    label: "Pacing Overlay HUD",
    endpoint: "/api/v2/prod/pacing-overlay",
    defaultTitle: "behavioral-drill-1",
  },
  {
    key: "f42",
    code: "R06-F42",
    label: "Whiteboard Drill",
    endpoint: "/api/v2/prod/whiteboard-drill",
    defaultTitle: "url-shortener-v1",
  },
  {
    key: "f43",
    code: "R06-F43",
    label: "Code Think-Aloud",
    endpoint: "/api/v2/prod/code-think-aloud",
    defaultTitle: "typescript",
  },
  {
    key: "f44",
    code: "R06-F44",
    label: "Consent Disclosure",
    endpoint: "/api/v2/prod/consent-disclosure",
    defaultTitle: "Dossier Notes (Disclosed to All Participants)",
  },
  {
    key: "f45",
    page: "/prod-studio/loop-narrative",
    code: "R06-F45",
    label: "Loop Narrative",
    endpoint: "/api/v2/prod/loop-narrative",
    defaultTitle: "staff-onsite-loop-1",
  },
  {
    key: "f46",
    code: "R06-F46",
    label: "Company 10-K Dossier",
    endpoint: "/api/v2/prod/company-intel-dossier",
    defaultTitle: "Stripe",
  },
  {
    key: "f47",
    code: "R06-F47",
    label: "Stress Interrupter",
    endpoint: "/api/v2/prod/stress-interrupter",
    defaultTitle: "skeptical",
  },
  {
    key: "f48",
    code: "R06-F48",
    label: "Accent Clarity",
    endpoint: "/api/v2/prod/accent-clarity",
    defaultTitle: "idempotency",
  },
  {
    key: "f49",
    code: "R06-F49",
    label: "Multi-Persona Panel",
    endpoint: "/api/v2/prod/multi-persona-panel",
    defaultTitle: "staff-panel-round",
  },
  {
    key: "f50",
    code: "R06-F50",
    label: "2-Min Memory Dump",
    endpoint: "/api/v2/prod/memory-dump",
    defaultTitle: "System Design Round 2",
  },
  {
    key: "f51",
    code: "R06-F51",
    label: "Take-Home Reviewer",
    endpoint: "/api/v2/prod/take-home-reviewer",
    defaultTitle: "payments-ledger-takehome",
  },
  {
    key: "f52",
    code: "R06-F52",
    label: "Anti-Repetition Guard",
    endpoint: "/api/v2/prod/story-anti-repetition",
    defaultTitle: "Migrated Postgres shards",
  },
  {
    key: "f53",
    page: "/prod-studio/exec-ambiguity-drill",
    code: "R06-F53",
    label: "Exec Ambiguity Drill",
    endpoint: "/api/v2/prod/exec-ambiguity-drill",
    defaultTitle: "Re-architect checkout org",
  },
  {
    key: "f54",
    page: "/prod-studio/comp-negotiation",
    code: "R06-F54",
    label: "Comp Negotiation",
    endpoint: "/api/v2/prod/comp-negotiation",
    defaultTitle: "Staff SWE Offer",
  },
  {
    key: "f55",
    code: "R06-F55",
    label: "Blind Peer-Swap",
    endpoint: "/api/v2/prod/blind-peer-swap",
    defaultTitle: "backend-systems",
  },
  {
    key: "f56",
    page: "/prod-studio/weak-spot-scheduler",
    code: "R06-F56",
    label: "Weak-Spot SM-2",
    endpoint: "/api/v2/prod/weak-spot-scheduler",
    defaultTitle: "Distributed Consensus",
  },
  {
    key: "f57",
    page: "/prod-studio/domain-case-study",
    code: "R06-F57",
    label: "Domain Case-Study",
    endpoint: "/api/v2/prod/domain-case-study",
    defaultTitle: "PM_PRODUCT_SENSE",
  },
  {
    key: "f58",
    code: "R06-F58",
    label: "Pre-Call Grounding",
    endpoint: "/api/v2/prod/pre-call-grounding",
    defaultTitle: "System Design Final",
  },
  {
    key: "f59",
    code: "R06-F59",
    label: "Project Knowledge Graph",
    endpoint: "/api/v2/prod/project-knowledge-graph",
    defaultTitle: "Checkout latency bug fix",
  },
  {
    key: "f60",
    code: "R06-F60",
    label: "Jargon Translator",
    endpoint: "/api/v2/prod/jargon-translator",
    defaultTitle: "We sharded Postgres with idempotent WAL compaction to cut p99 latency.",
  },
  {
    key: "f61",
    code: "R06-F61",
    label: "Offline Commute",
    endpoint: "/api/v2/prod/offline-commute-drills",
    defaultTitle: "system-design",
  },
  {
    key: "f62",
    code: "R06-F62",
    label: "Thank-You Drafter",
    endpoint: "/api/v2/prod/thank-you-drafter",
    defaultTitle: "Jordan Rivera",
  },
  {
    key: "f63",
    code: "R06-F63",
    label: "Grill Me on Code",
    endpoint: "/api/v2/prod/code-grill",
    defaultTitle: "payments-ledger",
  },
  {
    key: "f64",
    page: "/prod-studio/pipeline-leverage",
    code: "R06-F64",
    label: "Pipeline Leverage",
    endpoint: "/api/v2/prod/pipeline-leverage",
    defaultTitle: "2027-01-20T00:00:00Z",
  },
  {
    key: "f65",
    code: "R06-F65",
    label: "Red-Flag Detector",
    endpoint: "/api/v2/prod/behavioral-red-flag",
    defaultTitle: "They missed the deadline so I took over the whole launch myself.",
  },
  {
    key: "f66",
    code: "R06-F66",
    label: "Eye-Contact Coach",
    endpoint: "/api/v2/prod/eye-contact-coach",
    defaultTitle: "30",
  },
  {
    key: "f67",
    page: "/prod-studio/adaptive-prep-planner",
    code: "R06-F67",
    label: "Adaptive Prep Plan",
    endpoint: "/api/v2/prod/adaptive-prep-planner",
    defaultTitle: "Staff Backend Engineer",
  },
  {
    key: "f68",
    code: "R06-F68",
    label: "Reference Briefs",
    endpoint: "/api/v2/prod/reference-brief-pack",
    defaultTitle: "Staff SWE",
  },
  {
    key: "f69",
    page: "/prod-studio/rejection-autopsy",
    code: "R06-F69",
    label: "Rejection Autopsy",
    endpoint: "/api/v2/prod/rejection-autopsy",
    defaultTitle: "Acme Cloud",
  },
  {
    key: "f70",
    code: "R06-F70",
    label: "Bilingual Switch",
    endpoint: "/api/v2/prod/bilingual-switch-drill",
    defaultTitle: "hi-IN",
  },
  {
    key: "f71",
    code: "R06-F71",
    label: "Career Pivot",
    endpoint: "/api/v2/prod/career-pivot-reframer",
    defaultTitle: "Product Operations Lead",
  },
  {
    key: "f72",
    code: "R06-F72",
    label: "Quick-Card",
    endpoint: "/api/v2/prod/consent-quick-card",
    defaultTitle: "SLA",
  },
  {
    key: "f73",
    page: "/prod-studio/async-video-booth",
    code: "R06-F73",
    label: "Async Video Booth",
    endpoint: "/api/v2/prod/async-video-booth",
    defaultTitle: "Walk me through a time you handled an ambiguous deadline.",
  },
  {
    key: "f74",
    code: "R06-F74",
    label: "E2EE Vault",
    endpoint: "/api/v2/prod/e2ee-interview-vault",
    defaultTitle: "Senior Staff Loop Notes",
  },
  {
    key: "f75",
    code: "R06-F75",
    label: "Cohort Packs",
    endpoint: "/api/v2/prod/cohort-prep-pack",
    defaultTitle: "State University Career Center",
  },
  {
    key: "f76",
    page: "/prod-studio/culture-signal-tracker",
    code: "R06-F76",
    label: "Culture Matrix",
    endpoint: "/api/v2/prod/culture-signal-tracker",
    defaultTitle: "Acme Cloud",
  },
  {
    key: "f77",
    code: "R06-F77",
    label: "MCP Coach",
    endpoint: "/api/v2/prod/mcp-career-coach",
    defaultTitle: "Kestrel Agent",
  },
  {
    key: "f78",
    code: "R06-F78",
    label: "Readiness Index",
    endpoint: "/api/v2/prod/readiness-index-sync",
    defaultTitle: "System Design",
  },
  {
    key: "f79",
    code: "R06-F79",
    label: "Open-Weight GPU",
    endpoint: "/api/v2/prod/open-weight-gpu-strategy",
    defaultTitle: "Qwen2.5-7B",
  },
  {
    key: "f80",
    code: "R06-F80",
    label: "Autonomous NL",
    endpoint: "/api/v2/prod/autonomous-nl-execution",
    defaultTitle: "Build a 14-day prep schedule and generate reference briefs for Staff SWE.",
  },
];

// Some early feature heads return a count and an optional meta.featureCode.
// Validate the fields used for mutations before interpolating a record ID into a URL.
const studioRecord = z.object({
  id: z.string().regex(/^[\w-]{1,128}$/),
  status: z.string(),
  version: z.number().int().nonnegative(),
  auditChecksum: z.string().optional(),
  degradedFallbackUsed: z.boolean().optional(),
});
export type ProdRecord = z.infer<typeof studioRecord>;
const studioList = z.object({
  feature: z.string().optional(),
  meta: z.object({ featureCode: z.string().optional() }).optional(),
  degraded: z.boolean().optional(),
  usageUnitsTotal: z.number().nonnegative().optional(),
  items: z.array(studioRecord),
});

function buildCreatePayload(tab: FeatureKey, primaryText: string): Record<string, unknown> {
  switch (tab) {
    case "f01":
      return {
        targetRole: primaryText,
        targetCompany: "Acme Cloud",
        jobKeywords: ["typescript", "postgresql", "prisma"],
        evidenceBank: [
          {
            id: "ev-1",
            claim: `Delivered ${primaryText} initiatives with TypeScript and Prisma`,
            sourceRef: "resume#exp-1",
            metrics: ["99.95% SLA"],
          },
        ],
      };
    case "f02":
      return {
        resumeText: `Experienced ${primaryText} skilled in TypeScript, PostgreSQL, Prisma, and distributed systems.`,
        jobDescription: `Seeking ${primaryText} with TypeScript, PostgreSQL, and Prisma experience.`,
        requiredSkills: ["typescript", "postgresql", "prisma"],
        candidateYearsExperience: 7,
        requiredYearsExperience: 5,
      };
    case "f03":
      return {
        threadId: `thread-${Date.now()}`,
        subject: primaryText,
        bodySnippet: "We would love to schedule your technical interview loop next Tuesday.",
        senderDomain: "careers.acme.example",
        lamportClock: 1,
      };
    case "f04":
      return {
        companyName: primaryText,
        roleTitle: "Staff Engineer",
        baseSalaryAnnual: 210000,
        annualBonusPercent: 15,
        signOnBonus: 30000,
        equityGrantTotal: 400000,
        vestingSchedule: [25, 25, 25, 25],
        taxRatePercent: 32,
      };
    case "f05":
      return {
        companySlug: primaryText.toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "acme-cloud",
        companyName: primaryText,
        interviewerName: "Alex Rivera",
        interviewerRole: "Engineering Manager",
        publicSources: ["https://engineering.acme.example/architecture"],
        policyRules: [
          { id: "public_source_check", dependsOn: [] },
          { id: "pii_redaction", dependsOn: ["public_source_check"] },
        ],
      };
    case "f06":
      return {
        jobUrl: "https://boards.greenhouse.io/acme/jobs/101",
        jobTitle: primaryText,
        companyName: "Acme Cloud",
        queryText: primaryText,
      };
    case "f07":
      return {
        funnelName: primaryText,
        stages: [
          { stage: "APPLIED", count: 100, medianHours: 12 },
          { stage: "SCREEN", count: 40, medianHours: 48 },
          { stage: "OFFER", count: 8, medianHours: 72 },
        ],
      };
    case "f08":
      return {
        sessionTitle: primaryText,
        abiVersion: "v2",
        requestedCapabilities: ["read:resume", "write:annotation"],
        isolateQuotaMs: 15,
      };
    case "f09":
      return {
        resource: primaryText,
        relation: "viewer",
        subject: "user:member-1",
        tuples: [{ subject: "user:member-1", relation: "viewer", object: primaryText }],
      };
    case "f10":
      return {
        prompt: primaryText,
        maxCostPer1kUsd: 0.02,
        maxLatencyMs: 500,
        minQualityScore: 80,
      };
    case "f11":
      return {
        serviceName: primaryText,
        spans: [{ traceId: "tr-1", operation: "GET /dossiers", durationMs: 45, status: "ok", tokenCostUsd: 0.02 }],
      };
    case "f12":
      return {
        toolName: primaryText,
        parameters: { resumeId: "res-1" },
        requiredScopes: ["mcp:read"],
        grantedScopes: ["mcp:read"],
      };
    case "f13":
      return {
        eventType: primaryText,
        source: "/api/v2/prod/cloudevents-bridge",
        targetUrl: "https://hooks.acme.example/events",
        payload: { ok: true },
      };
    case "f14":
      return {
        indexName: "dossiers-v1",
        queryText: primaryText,
        documents: [{ id: "doc-1", text: primaryText, embedding: [0.8, 0.2, 0.1] }],
        queryEmbedding: [0.8, 0.2, 0.1],
      };
    case "f15":
      return {
        pipelineId: primaryText,
        baselineEndpoints: [{ path: "/api/v2/prod/job-clipper", method: "GET", requiredFields: ["id"] }],
        candidateEndpoints: [{ path: "/api/v2/prod/job-clipper", method: "GET", requiredFields: ["id"] }],
      };
    case "f16":
      return {
        grantScope: primaryText,
        contractVersion: "1.0.0",
        targetLanguage: "typescript",
        operations: [{ operationId: "listDossiers", method: "GET", path: "/api/v2/prod/openapi-sdk", requestFields: [], responseFields: ["id", "status"] }],
      };
    case "f17":
      return {
        partitionKey: primaryText,
        retentionDays: 90,
        bucketCount: 16,
      };
    case "f18":
      return {
        vaultResourceId: primaryText,
        secretPayload: "redacted-in-studio-demo",
        subjectRole: "owner",
        requiredPermission: "vault:write",
      };
    case "f19":
      return {
        templateSlug: primaryText,
        sourceFormat: "csv",
        stage: "UPLOAD",
      };
    case "f20":
      return {
        planTier: primaryText === "FREE" || primaryText === "COACH" || primaryText === "INSTITUTIONAL" ? primaryText : "PRO",
        meteredUnits: 10,
      };
    case "f21":
      return {
        cacheNamespace: primaryText,
        routePattern: "/api/v2/prod/resume-tailoring",
        baselineP95Ms: 240,
        optimizedP95Ms: 110,
      };
    case "f22":
      return {
        documentId: primaryText,
        lamportClock: 1,
        updates: [{ clientId: "editor-1", clock: 1, key: "summary", value: "Updated STAR story" }],
      };
    case "f23":
      return {
        dashboardId: primaryText,
        tokenTtlSeconds: 300,
        widgets: [{ id: "w-1", metric: "offer_rate", value: 42 }],
      };
    case "f24":
      return {
        templateKey: primaryText,
        title: "Candidate Dossier Report",
        sections: [{ heading: "Overview", body: "Verified metrics and interview prep summary." }],
      };
    case "f25":
      return {
        flagKey: primaryText,
        subjectId: "user-1",
        variants: [{ name: "control", weight: 50 }, { name: "treatment", weight: 50 }],
      };
    case "f26":
      return {
        senderDomain: primaryText,
        recipients: ["recruiter@acme.com"],
        subject: "Interview Follow-Up",
        replyThreadId: "thr_demo_1",
      };
    case "f27":
      return {
        idpProtocol: primaryText === "OIDC_1_0" ? "OIDC_1_0" : "SAML_2_0",
        issuer: "https://idp.enterprise.example",
        groups: [{ groupName: "engineering", role: "member", memberExternalIds: ["ext-1"] }],
      };
    case "f28":
      return {
        graphNamespace: primaryText,
        seedEntity: "staff-engineer",
        hopCount: 2,
        edges: [{ from: "staff-engineer", to: "distributed-systems", relation: "REQUIRES", weight: 0.9 }],
      };
    case "f29":
      return {
        localeCode: primaryText,
        transcriptText: "Walk me through a distributed caching outage you resolved.",
        codec: "opus",
      };
    case "f30":
      return {
        documentName: primaryText,
        pageCount: 2,
        estimatedConfidence: 0.94,
        blocks: [{ page: 1, text: "Senior Engineer", bbox: [0.1, 0.1, 0.5, 0.2], confidence: 0.95 }],
      };
    case "f31":
      return {
        chartVersion: primaryText,
        replicaCount: 3,
        registryMirror: "registry.internal.corp",
        images: [{ name: "app", digest: "sha256:" + "a".repeat(64) }],
      };
    case "f32":
      return {
        pluginSlug: primaryText,
        semver: "1.0.0",
        capabilities: ["hook:resume.enrich", "storage:kv.read"],
      };
    case "f33":
      return {
        localeCode: primaryText,
        messages: { greeting: "Hello {name}", apply: "Apply now" },
      };
    case "f34":
      return {
        deviceId: primaryText,
        lastSyncedCursor: 10,
        lighthousePwaScore: 98,
        mutations: [{ mutationId: "mut-1", entityType: "application", operation: "upsert", clientSeq: 11 }],
      };
    case "f35":
      return {
        agentProfile: primaryText,
        stepBudget: 6,
        tokenBudget: 8000,
        steps: [
          { id: "plan", action: "analyze_role", estimatedTokens: 1200, dependsOn: [] },
          { id: "execute", action: "tailor_resume", estimatedTokens: 1800, dependsOn: ["plan"] },
        ],
      };
    case "f36":
      return {
        homeRegion: primaryText,
        replicaRegions: ["eu-west-1", "ap-south-1"],
        residencyPolicy: "GLOBAL_ACTIVE_ACTIVE",
      };
    case "f37":
      return {
        partnerOrgId: primaryText,
        offeredCapabilities: ["dossier:read.anonymized", "rubric:benchmark.read"],
        requestedCapabilities: ["dossier:read.anonymized"],
      };
    case "f38":
      return {
        workspaceSlug: primaryText,
        activeRoute: "/dossiers",
        standaloneMode: true,
      };
    case "f39":
      return {
        deviceId: primaryText,
        lastSeq: 4,
        airGappedMode: false,
        deltaOps: [{ opId: "op-1", entityId: "dossier-1", baseSeq: 4, opType: "upsert" }],
      };
    case "f40":
      return {
        platformId: primaryText,
        participatingRepos: ["R04", "R06", "R19"],
        standaloneFallbackEnabled: true,
      };
    case "f41":
      return {
        sessionLabel: primaryText,
        segments: [{ wordCount: 90, durationSec: 35, transcript: "We scaled cache hit rate to 98 percent." }],
      };
    case "f42":
      return {
        templateSlug: primaryText,
        targetQps: 25000,
        nodes: [
          { id: "gw", kind: "gateway", replicated: true },
          { id: "db", kind: "database", replicated: false },
        ],
        edges: [{ from: "gw", to: "db" }],
      };
    case "f43":
      return {
        language: primaryText,
        checkpoints: [{ timestampSec: 10, symbolName: "twoSum", hasLoopOrRecursion: true, handlesEdgeCase: true }],
        utterances: [{ timestampSec: 12, utterance: "This hash map runs in O(n) time and handles empty arrays." }],
      };
    case "f44":
      return {
        policyMode: "MEETING_SAFE_DISCLOSED",
        meetingPlatform: "zoom",
        visibleBadgeText: primaryText,
        requestedWindowHooks: ["visible_note_sidebar"],
      };
    case "f45":
      return {
        loopKey: primaryText,
        rounds: [
          { roundNumber: 1, interviewerName: "Alex", storyId: "star-01", storySummary: "Migrated monolith to zero-downtime Postgres shards", metricsUsed: ["99.99% uptime"] },
        ],
      };
    case "f46":
      return {
        companyName: primaryText,
        companyTicker: "STRP",
        sources: [
          {
            url: "https://stripe.com/blog/distributed-ledger-architecture",
            kind: "eng_blog",
            title: "Distributed Ledger Architecture",
            excerpt: "Stripe uses sharded PostgreSQL clusters with idempotent write-ahead ledgers.",
          },
        ],
      };
    case "f47":
      return {
        toneProfile: "skeptical",
        interruptionFrequencyPerMin: 2,
        turns: [{ text: "We partitioned the hot shard key to eliminate lock contention.", durationSec: 32, recoveredComposure: true }],
      };
    case "f48":
      return {
        tokens: [{ term: primaryText, asrConfidence: 0.68, syllableCount: 5, isTechnicalTerm: true }],
      };
    case "f49":
      return {
        topic: primaryText,
        panelists: [
          { role: "EM", voiceId: "voice-em-01", agenda: "ownership" },
          { role: "PM", voiceId: "voice-pm-02", agenda: "customer_impact" },
          { role: "STAFF_ENG", voiceId: "voice-staff-03", agenda: "scalability" },
        ],
        candidateAnswer: "We shipped phased rollouts with SLO error budgets and reduced checkout latency by 38%.",
      };
    case "f50":
      return {
        roundLabel: primaryText,
        interviewerName: "Jordan",
        durationSec: 110,
        memoTranscript: "They asked how do you prevent split-brain during regional failover? I struggled with quorum lease renewal math.",
      };
    case "f51":
      return {
        repoName: primaryText,
        readmeText: "Setup instructions: yarn install && yarn test. Architecture and trade-offs explained.",
        files: [{ path: "src/ledger/engine.ts", lines: 220, hasTests: true, complexityScore: 38 }],
      };
    case "f52":
      return {
        liveSnippet: primaryText,
        loggedStories: [{ storyId: "star-1", roundLabel: "Round 1", summary: "Led database sharding migration with zero downtime." }],
      };
    case "f53":
      return {
        levelBand: "L6_STAFF",
        promptText: primaryText,
        clarifyingQuestions: ["What are our top latency and revenue constraints for Q3?", "Which teams own downstream SLAs?"],
        proposedStrategy: "Phase rollout with clear trade-off guardrails and cross-team alignment.",
      };
    case "f54":
      return {
        roleTitle: primaryText,
        baseOfferUsd: 240000,
        equityAnnualUsd: 160000,
        signOnUsd: 35000,
        targetTotalCompUsd: 480000,
        competingOfferUsd: 465000,
      };
    case "f55":
      return {
        roleTrack: primaryText,
        levelBand: "L5",
        preferredFormat: "system_design",
      };
    case "f56":
      return {
        interviewDateIso: "2027-01-15T00:00:00Z",
        drills: [
          { conceptId: "c1", title: primaryText, scorePct: 58, previousEasiness: 2.5, previousIntervalDays: 3, repetitions: 1 },
        ],
      };
    case "f57":
      return {
        verticalPack: "PM_PRODUCT_SENSE",
        caseIndex: 1,
        candidateAnalysis: "Segment users, define north-star activation metric, and prioritize low-effort onboarding friction fixes.",
        durationMin: 30,
      };
    case "f58":
      return {
        upcomingRoundLabel: primaryText,
        confidenceAnchor: "I have debugged production latency incidents end-to-end and explain trade-offs clearly.",
        durationSec: 90,
      };
    case "f59":
      return {
        queryPrompt: primaryText,
        nodes: [
          { id: "role-1", kind: "role", label: "Staff SWE", summary: "Led checkout services" },
          { id: "bug-1", kind: "bug_fix", label: "Pool Leak Fix", summary: "Fixed checkout latency spike" },
        ],
        edges: [{ from: "role-1", to: "bug-1", relation: "resolved" }],
      };
    case "f60":
      return {
        audiencePersona: "EXECUTIVE",
        explanationText: primaryText,
      };
    case "f61":
      return {
        track: primaryText,
        durationMin: 30,
        prompts: [
          { promptId: "p1", question: "How do you prevent cascading retries?", transcriptAnswer: "Use exponential backoff with jitter and a bounded circuit breaker." },
        ],
      };
    case "f62":
      return {
        interviewerName: primaryText,
        companyName: "Acme Corp",
        roleTitle: "Staff SWE",
        topicsDiscussed: ["idempotent webhook design", "regional failover"],
        followUpProofPoint: "Reduced duplicate charge rate to 0% in Q4.",
      };
    case "f63":
      return {
        repoName: primaryText,
        primaryLanguage: "TypeScript",
        modules: [
          { filePath: "src/ledger/engine.ts", symbols: ["applyEntry", "reconcileBalance"], lineCount: 240, complexity: 42 },
        ],
      };
    case "f64":
      return {
        targetAlignmentWeekIso: primaryText,
        loops: [
          { company: "Alpha Corp", stage: "OFFER", expectedDecisionDateIso: "2027-01-15T00:00:00Z", offerDeadlineDateIso: "2027-01-18T00:00:00Z", priorityRank: 2 },
          { company: "Beta Labs", stage: "FINAL", expectedDecisionDateIso: "2027-01-28T00:00:00Z", priorityRank: 1 },
        ],
      };
    case "f65":
      return {
        transcript: primaryText,
      };
    case "f66":
      return {
        lightingLux: 420,
        eyeLineOffsetDeg: 4,
        postureTiltDeg: 3,
        frameRateFps: 30,
        uploadedVideoBytes: 0,
      };
    case "f67":
      return {
        targetRole: primaryText,
        horizonDays: 14,
        interviewDateIso: "2027-02-01T00:00:00Z",
        dailyMinutesBudget: 60,
        skippedDayIndices: [3],
        gaps: [{ topic: "Distributed Consensus", severity: "HIGH", estimatedMinutes: 50 }],
      };
    case "f68":
      return {
        targetRole: primaryText,
        companyName: "Acme Corp",
        loopThemes: ["technical leadership", "incident ownership"],
        references: [{ name: "Alex Chen", relationship: "Former Director", sharedWins: ["Cut p99 latency by 45%"] }],
      };
    case "f69":
      return {
        companyName: primaryText,
        stageReached: "ONSITE",
        rejectionFeedback: "System design lacked capacity math and failure mode trade-offs.",
        debriefNotes: ["Missed backpressure calculation", "Rushed behavioral impact metrics", "Did not clarify SLA"],
      };
    case "f70":
      return {
        primaryLocale: "en-US",
        secondaryLocale: "hi-IN",
        turns: [
          { locale: "en-US", utterance: "Let us review the regional failover design." },
          { locale: "hi-IN", utterance: "Hum active-active replication aur automatic health checks use karenge." },
        ],
      };
    case "f71":
      return {
        priorDomain: "Military Logistics",
        targetRole: primaryText,
        transferableSkills: ["incident triage", "supply chain SLA"],
        accomplishments: ["Reduced dispatch lead time by 35%"],
      };
    case "f72":
      return {
        consentModeVisible: true,
        queryKeyword: primaryText,
        cards: [{ acronym: "SLA", fact: "Service Level Agreement", metric: "99.95% uptime" }],
      };
    case "f73":
      return {
        promptText: primaryText,
        prepSeconds: 30,
        recordSeconds: 120,
        singleTakeEnforced: true,
        actualDurationSec: 95,
        transcript: "I aligned engineering and product stakeholders and shipped two weeks early with 40% fewer defects.",
      };
    case "f74":
      return {
        vaultLabel: primaryText,
        cipherAlgorithm: "AES-256-GCM",
        keyId: "client-zk-key-001",
        ivBase64: "MTIzNDU2Nzg5MDEy",
        authTagBase64: "YWJjZGVmZ2hpamtsbW5vcA==",
        ciphertextBase64: "U2VhbGVkQ2lwaGVydGV4dEJ5dGVzT25seQ==",
        autoPurgePostHireDays: 14,
      };
    case "f75":
      return {
        institutionName: primaryText,
        packId: "cohort-2026-fall",
        packPrompts: ["Explain ACID isolation levels", "Describe a difficult trade-off"],
        studentOwnedOnly: true,
      };
    case "f76":
      return {
        companies: [
          {
            companyName: primaryText,
            interviewerResponses: [
              { question: "How is on-call load managed?", answer: "Dedicated rotation with comp time.", signal: "GREEN" },
            ],
          },
        ],
      };
    case "f77":
      return {
        clientAgentName: primaryText,
        requestedScopes: ["r06:dossier:read", "r06:weakspots:read", "r06:schedule:read", "r06:drills:run", "r06:stories:read", "r06:readiness:read"],
      };
    case "f78":
      return {
        milestones: [{ domain: primaryText, scorePct: 86, recordedAtIso: "2026-12-18T00:00:00Z" }],
        optInP7Sync: true,
        allowEmployerAccess: false,
      };
    case "f79":
      return {
        modelFamily: "Qwen2.5-7B",
        method: "QLORA_4BIT",
        datasetTokensMillions: 25,
        targetGpuTier: "L4_24GB",
      };
    case "f80":
      return {
        naturalLanguagePrompt: primaryText,
        executionMode: "PLAN_ONLY",
        steps: [
          { stepId: "s1", action: "Extract target role gaps", dependsOn: [], requiresApproval: false },
          { stepId: "s2", action: "Generate 14-day study plan", dependsOn: ["s1"], requiresApproval: false },
        ],
      };
  }
}

function buildPatchPayload(tab: FeatureKey, version: number): Record<string, unknown> {
  switch (tab) {
    case "f01":
      return { expectedVersion: version, targetCompany: "Acme Cloud (Updated)" };
    case "f02":
      return { expectedVersion: version, candidateYearsExperience: 8 };
    case "f03":
      return { expectedVersion: version, subject: "Final offer discussion", lamportClock: version + 1 };
    case "f04":
      return { expectedVersion: version, baseSalaryAnnual: 225000 };
    case "f05":
      return { expectedVersion: version, interviewerRole: "Director of Engineering" };
    case "f06":
      return { expectedVersion: version, jobTitle: "Principal Systems Engineer" };
    case "f07":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f08":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f09":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f10":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f11":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f12":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f13":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f14":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f15":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f16":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f17":
      return { expectedVersion: version, status: "READY" };
    case "f18":
      return { expectedVersion: version, status: "SEALED" };
    case "f19":
      return { expectedVersion: version, status: "READY" };
    case "f20":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f21":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f22":
      return { expectedVersion: version, status: "SYNCED" };
    case "f23":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f24":
      return { expectedVersion: version, status: "RENDERED" };
    case "f25":
      return { expectedVersion: version, status: "ASSIGNED" };
    case "f26":
      return { expectedVersion: version, status: "ENQUEUED" };
    case "f27":
      return { expectedVersion: version, status: "SYNCED" };
    case "f28":
      return { expectedVersion: version, status: "ENRICHED" };
    case "f29":
      return { expectedVersion: version, status: "STREAMING" };
    case "f30":
      return { expectedVersion: version, status: "EXTRACTED" };
    case "f31":
      return { expectedVersion: version, status: "RECONCILED" };
    case "f32":
      return { expectedVersion: version, status: "INSTALLED" };
    case "f33":
      return { expectedVersion: version, status: "COMPILED" };
    case "f34":
      return { expectedVersion: version, status: "SYNCED" };
    case "f35":
      return { expectedVersion: version, status: "EXECUTED" };
    case "f36":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f37":
      return { expectedVersion: version, status: "NEGOTIATED" };
    case "f38":
      return { expectedVersion: version, status: "BOOTSTRAPPED" };
    case "f39":
      return { expectedVersion: version, status: "SYNCED" };
    case "f40":
      return { expectedVersion: version, status: "BOUND" };
    case "f41":
      return { expectedVersion: version, status: "ANALYZED" };
    case "f42":
      return { expectedVersion: version, status: "CRITIQUED" };
    case "f43":
      return { expectedVersion: version, status: "SCORED" };
    case "f44":
      return { expectedVersion: version, status: "DISCLOSED" };
    case "f45":
      return { expectedVersion: version, status: "THREADED" };
    case "f46":
      return { expectedVersion: version, status: "COMPILED" };
    case "f47":
      return { expectedVersion: version, status: "SIMULATED" };
    case "f48":
      return { expectedVersion: version, status: "COACHED" };
    case "f49":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f50":
      return { expectedVersion: version, status: "EXTRACTED" };
    case "f51":
      return { expectedVersion: version, status: "REVIEWED" };
    case "f52":
      return { expectedVersion: version, status: "CLEAR" };
    case "f53":
      return { expectedVersion: version, status: "SCORED" };
    case "f54":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f55":
      return { expectedVersion: version, status: "MATCHED" };
    case "f56":
      return { expectedVersion: version, status: "SCHEDULED" };
    case "f57":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f58":
      return { expectedVersion: version, status: "GROUNDED" };
    case "f59":
      return { expectedVersion: version, status: "INDEXED" };
    case "f60":
      return { expectedVersion: version, status: "SCORED" };
    case "f61":
      return { expectedVersion: version, status: "SYNCED" };
    case "f62":
      return { expectedVersion: version, status: "DRAFTED" };
    case "f63":
      return { expectedVersion: version, status: "READY" };
    case "f64":
      return { expectedVersion: version, status: "ALIGNED" };
    case "f65":
      return { expectedVersion: version, status: "ANALYZED" };
    case "f66":
      return { expectedVersion: version, status: "PASSED" };
    case "f67":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f68":
      return { expectedVersion: version, status: "READY" };
    case "f69":
      return { expectedVersion: version, status: "DIAGNOSED" };
    case "f70":
      return { expectedVersion: version, status: "COMPLETED" };
    case "f71":
      return { expectedVersion: version, status: "READY" };
    case "f72":
      return { expectedVersion: version, status: "PINNED" };
    case "f73":
      return { expectedVersion: version, status: "SCORED" };
    case "f74":
      return { expectedVersion: version, status: "SEALED" };
    case "f75":
      return { expectedVersion: version, status: "IMPORTED" };
    case "f76":
      return { expectedVersion: version, status: "SCORED" };
    case "f77":
      return { expectedVersion: version, status: "ACTIVE" };
    case "f78":
      return { expectedVersion: version, status: "COMPUTED" };
    case "f79":
      return { expectedVersion: version, status: "RECOMMENDED" };
    case "f80":
      return { expectedVersion: version, status: "PLANNED" };
  }
}

export function ProdStudioClient() {
  const [activeKey, setActiveKey] = useState<FeatureKey>("f01");
  const [primaryInput, setPrimaryInput] = useState(BATCH01_TABS[0].defaultTitle);
  const [items, setItems] = useState<ProdRecord[]>([]);
  const [degraded, setDegraded] = useState(false);
  const [usageUnits, setUsageUnits] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const pending = useRef<{ key: string; body: string } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const activeTab = BATCH01_TABS.find((t) => t.key === activeKey) ?? BATCH01_TABS[0];

  const [refresh, setRefresh] = useState(0);

  function reloadRecords() {
    setLoading(true);
    setErrorMessage(null);
    setRefresh(value => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    async function syncTab() {
      try {
        const response = await fetch(activeTab.endpoint, {
          signal: controller.signal,
          cache: "no-store",
          method: "GET",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });
        if (response.status === 404) {
          throw new Error(activeTab.code + " is not installed on this deployment.");
        }
        if (!response.ok) {
          const errBody = (await response.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          throw new Error(errBody?.error?.message ?? `Request failed (${response.status})`);
        }
        const result = studioList.safeParse(await response.json());
        if (!result.success || [result.data.feature, result.data.meta?.featureCode].some(code => code !== undefined && code !== activeTab.code)) {
          throw new Error("Unexpected response for " + activeTab.code + ".");
        }
        if (!controller.signal.aborted) {
          const data = result.data;
          setUnavailable(false);
          setItems(data.items);
          setDegraded(Boolean(data.degraded));
          setUsageUnits(data.usageUnitsTotal);
          setErrorMessage(null);
          setLoading(false);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setUnavailable(true);
          setDegraded(false);
          setUsageUnits(undefined);
          setErrorMessage(err instanceof Error ? err.message : "Failed to load records.");
          setItems([]);
          setLoading(false);
        }
      }
    }
    void syncTab();
    return () => {
      controller.abort();
    };
  }, [activeTab, refresh]);

  function handleSelectTab(tab: FeatureTab) {
    if (tab.key === activeKey || submitting) return;
    pending.current = null;
    setLoading(true);
    setUnavailable(false);
    setItems([]);
    setUsageUnits(undefined);
    setDegraded(false);
    setErrorMessage(null);
    setActiveKey(tab.key);
    setPrimaryInput(tab.defaultTitle);
    setStatusMessage(null);
  }

  async function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading || unavailable || submitting) return;
    if (!primaryInput.trim()) {
      setErrorMessage("Please enter a value before submitting.");
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      pending.current ??= {
        key: "ui-" + activeTab.key + "-" + crypto.randomUUID(),
        body: JSON.stringify(buildCreatePayload(activeTab.key, primaryInput.trim())),
      };
      const response = await fetch(activeTab.endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": pending.current.key,
        },
        body: pending.current.body,
      });
      if (!response.ok) {
        const errBody = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(errBody?.error?.message ?? `Create failed (${response.status})`);
      }
      pending.current = null;
      setStatusMessage(`${activeTab.code} record created.`);
      reloadRecords();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Create request failed.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUpdate(record: ProdRecord) {
    setSubmitting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const response = await fetch(`${activeTab.endpoint}/${record.id}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildPatchPayload(activeTab.key, record.version)),
      });
      if (!response.ok) {
        const errBody = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(errBody?.error?.message ?? `Update failed (${response.status})`);
      }
      setStatusMessage(`Updated ${record.id} to v${record.version + 1}.`);
      reloadRecords();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Update failed.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(record: ProdRecord) {
    setSubmitting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const response = await fetch(`${activeTab.endpoint}/${record.id}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!response.ok) {
        const errBody = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(errBody?.error?.message ?? `Delete failed (${response.status})`);
      }
      setStatusMessage(`Archived ${record.id} (usage ledger preserved).`);
      reloadRecords();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
        <div>
          <h1 className="text-2xl font-semibold">Studio · R06-F01–F80</h1>
          <p className="text-sm text-neutral-600">
            Select an installed feature. Creating a sample record uses your subject and example data and may consume usage units.
          </p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <span
            role="status"
            className={loading || unavailable || degraded ? "rounded bg-amber-100 px-2 py-1 text-amber-900" : "rounded bg-emerald-100 px-2 py-1 text-emerald-900"}
          >
            {loading ? "Checking…" : unavailable ? "Unavailable" : degraded ? "Degraded Fallback Active" : "Healthy"}
          </span>
          <span className="rounded bg-neutral-100 px-2 py-1 text-neutral-800">
            Usage Units: {loading || unavailable ? "—" : usageUnits ?? "Unreported"}
          </span>
        </div>
      </header>

      <nav aria-label="Studio features" className="flex flex-wrap gap-2">
        {BATCH01_TABS.map((tab) => {
          if (tab.page) {
            const style = "rounded border border-sky-700/40 bg-sky-500/10 px-3 py-1.5 text-sm font-medium hover:underline";
            const label = <>{tab.code}: {tab.label} →</>;
            // A client-side transition would retain Studio's document policy, which denies device access.
            if (tab.key === "f73") return <a key={tab.key} className={style} href={tab.page}>{label}</a>;
            return <Link key={tab.key} href={tab.page} prefetch={false} className={style}>{label}</Link>;
          }
          const isSelected = tab.key === activeTab.key;
          return (
            <button
              key={tab.key}
              type="button"
              disabled={submitting}
              aria-pressed={isSelected}
              onClick={() => handleSelectTab(tab)}
              className={
                isSelected
                  ? "rounded bg-neutral-900 px-3 py-1.5 text-sm font-medium text-white"
                  : "rounded border px-3 py-1.5 text-sm text-neutral-700 hover:bg-neutral-50"
              }
            >
              {tab.code}: {tab.label}
            </button>
          );
        })}
      </nav>

      {errorMessage ? (
        <div role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {errorMessage}{" "}
          <button type="button" className="underline" disabled={loading || submitting} onClick={reloadRecords}>
            Refresh records
          </button>
        </div>
      ) : null}

      {statusMessage ? (
        <div role="status" className="rounded border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800">
          {statusMessage}
        </div>
      ) : null}

      <form onSubmit={handleCreate} className="flex flex-wrap items-end gap-3 rounded border p-4">
        <div className="min-w-64 flex-1">
          <label htmlFor="prod-primary-input" className="mb-1 block text-sm font-medium">
            {activeTab.code} Input Title / Subject
          </label>
          <input
            id="prod-primary-input"
            type="text"
            value={primaryInput}
            disabled={submitting || unavailable}
            onChange={(e) => { pending.current = null; setPrimaryInput(e.target.value); }}
            className="w-full rounded border px-3 py-2 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={submitting || unavailable || loading}
          className="rounded bg-neutral-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {submitting ? "Running..." : `Create ${activeTab.code}`}
        </button>
      </form>

      <section aria-label="Persisted Records" className="space-y-3">
        {loading ? (
          <p className="text-sm text-neutral-500">Loading records...</p>
        ) : errorMessage && !items.length ? null : items.length === 0 ? (
          <p className="rounded border border-dashed p-6 text-center text-sm text-neutral-500">
            No {activeTab.code} records yet. Create one above to verify live persistence.
          </p>
        ) : (
          <ul className="divide-y rounded border">
            {items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
                <div>
                  <span className="font-mono font-medium">{item.id}</span>
                  <span className="ml-2 rounded bg-neutral-100 px-2 py-0.5 text-xs">
                    {item.status} (v{item.version})
                  </span>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => handleUpdate(item)}
                    className="rounded border px-2.5 py-1 text-xs hover:bg-neutral-50"
                  >
                    Update (v{item.version})
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => handleDelete(item)}
                    className="rounded border border-red-300 px-2.5 py-1 text-xs text-red-700 hover:bg-red-50"
                  >
                    Archive
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
