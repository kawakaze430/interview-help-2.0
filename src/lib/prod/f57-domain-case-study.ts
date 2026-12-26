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
  type DomainCaseStudySimRow,
  PrismaDomainCaseStudySimRepository,
} from "@/lib/prod/batch12-repositories";

export const F57_FEATURE_CODE = "R06-F57";
export const F57_EVENT_TYPE = "com.vitatalent.r06.domain_case_study_sim.v1";
export const F57_EVENT_SOURCE = "/api/v2/prod/domain-case-study";
const F57_GENESIS_CHECKSUM = "0".repeat(64);
export const F57_CASES_PER_PACK = 15;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const VerticalPackSchema = z.enum([
  "PM_PRODUCT_SENSE",
  "CLINICAL_OSCE",
  "MBB_CONSULTING",
]);

export type VerticalPack = z.infer<typeof VerticalPackSchema>;

export interface CaseExhibitMetric {
  readonly label: string;
  readonly value: string;
  readonly trend: "up" | "down" | "flat";
}

export interface CaseExhibit {
  readonly exhibitId: string;
  readonly title: string;
  readonly format: "metrics_table" | "chart_series" | "clinical_vitals" | "financial_bridge";
  readonly metrics: readonly CaseExhibitMetric[];
  readonly notes: string;
}

export interface CaseDefinition {
  readonly caseId: string;
  readonly pack: VerticalPack;
  readonly title: string;
  readonly difficulty: "standard" | "senior" | "principal";
  readonly durationMin: number;
  readonly prompt: string;
  readonly rubricKeywords: readonly string[];
  readonly exhibits: readonly CaseExhibit[];
}

export const CASE_STUDY_CATALOG: Record<VerticalPack, readonly CaseDefinition[]> = {
  PM_PRODUCT_SENSE: [
    {
      caseId: "PM-01",
      pack: "PM_PRODUCT_SENSE",
      title: "Marketplace Checkout Drop-Off Recovery",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Diagnose a 9.4% drop in mobile checkout conversion after a shipping fee change and propose a staged experiment.",
      rubricKeywords: ["funnel", "cohort", "experiment", "retention", "tradeoff"],
      exhibits: [{ exhibitId: "PM-01-EX1", title: "Funnel Conversion", format: "metrics_table", metrics: [{ label: "Cart to Pay", value: "61.2%", trend: "down" }, { label: "AOV", value: "$78", trend: "up" }], notes: "Drop concentrated on iOS 18." }],
    },
    {
      caseId: "PM-02",
      pack: "PM_PRODUCT_SENSE",
      title: "B2B Onboarding Activation Lift",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Prioritize features to move 7-day workspace activation from 34% to 50% without adding sales-assisted onboarding.",
      rubricKeywords: ["activation", "north star", "segment", "prioritization", "metric"],
      exhibits: [{ exhibitId: "PM-02-EX1", title: "Activation Steps", format: "chart_series", metrics: [{ label: "Invite Sent", value: "58%", trend: "flat" }, { label: "First Integration", value: "29%", trend: "down" }], notes: "SSO stalls SMB admins." }],
    },
    {
      caseId: "PM-03",
      pack: "PM_PRODUCT_SENSE",
      title: "Freemium to Pro Pricing Tier Redesign",
      difficulty: "principal",
      durationMin: 40,
      prompt: "Design a usage-based tier boundary for an AI writing assistant while protecting viral referral growth.",
      rubricKeywords: ["pricing", "willingness", "cannibalization", "margin", "experiment"],
      exhibits: [{ exhibitId: "PM-03-EX1", title: "Tier Distribution", format: "metrics_table", metrics: [{ label: "Free Active", value: "84%", trend: "up" }, { label: "Pro Conversion", value: "3.1%", trend: "flat" }], notes: "Power users hit GPU cap early." }],
    },
    {
      caseId: "PM-04",
      pack: "PM_PRODUCT_SENSE",
      title: "Short-Form Video Feed Ranking Shift",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Balance session completion rate against creator diversity after a watch-time ranking update reduced new creator reach.",
      rubricKeywords: ["guardrail", "ranking", "ecosystem", "creator", "retention"],
      exhibits: [{ exhibitId: "PM-04-EX1", title: "Feed Health", format: "chart_series", metrics: [{ label: "Watch Time", value: "+11%", trend: "up" }, { label: "New Creator Reach", value: "-24%", trend: "down" }], notes: "Concentration risk in top 2%." }],
    },
    {
      caseId: "PM-05",
      pack: "PM_PRODUCT_SENSE",
      title: "Enterprise Notification Fatigue Mitigation",
      difficulty: "standard",
      durationMin: 25,
      prompt: "Reduce mute rates on Slack/email alerts by 40% while keeping SLA-critical escalations delivered inside 60 seconds.",
      rubricKeywords: ["notification", "precision", "recall", "latency", "segment"],
      exhibits: [{ exhibitId: "PM-05-EX1", title: "Alert Volume", format: "metrics_table", metrics: [{ label: "Daily Alerts/User", value: "47", trend: "up" }, { label: "Mute Rate", value: "31%", trend: "up" }], notes: "Low-severity noise dominates." }],
    },
    {
      caseId: "PM-06",
      pack: "PM_PRODUCT_SENSE",
      title: "Ride-Hailing Driver Cancellation Spike",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Address a 6-point jump in driver cancellations during airport peak windows without inflating rider ETA.",
      rubricKeywords: ["supply", "demand", "incentive", "eta", "marketplace"],
      exhibits: [{ exhibitId: "PM-06-EX1", title: "Airport Queue", format: "metrics_table", metrics: [{ label: "Cancel Rate", value: "14.8%", trend: "up" }, { label: "Pickup ETA", value: "9.2m", trend: "up" }], notes: "Traffic rerouting hits net fare." }],
    },
    {
      caseId: "PM-07",
      pack: "PM_PRODUCT_SENSE",
      title: "Collaborative Docs Offline Sync Strategy",
      difficulty: "principal",
      durationMin: 40,
      prompt: "Define the MVP scope and conflict-resolution UX for offline mobile editing in a real-time workspace app.",
      rubricKeywords: ["conflict", "reliability", "scope", "latency", "ux"],
      exhibits: [{ exhibitId: "PM-07-EX1", title: "Offline Sessions", format: "chart_series", metrics: [{ label: "Drop Events", value: "12%/wk", trend: "up" }, { label: "Recovery NPS", value: "18", trend: "down" }], notes: "Commuters lose last paragraph." }],
    },
    {
      caseId: "PM-08",
      pack: "PM_PRODUCT_SENSE",
      title: "Search Zero-Result Rate Reduction",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Lower e-commerce zero-result searches from 11% to under 4% using semantic fallback without degrading precision.",
      rubricKeywords: ["search", "precision", "recall", "fallback", "conversion"],
      exhibits: [{ exhibitId: "PM-08-EX1", title: "Query Mix", format: "metrics_table", metrics: [{ label: "Zero Results", value: "11.3%", trend: "flat" }, { label: "Exit Rate", value: "64%", trend: "up" }], notes: "Long-tail typos lead failures." }],
    },
    {
      caseId: "PM-09",
      pack: "PM_PRODUCT_SENSE",
      title: "Fintech Instant Payout Risk Controls",
      difficulty: "principal",
      durationMin: 45,
      prompt: "Design instant debit payout eligibility rules that keep chargeback losses below 18 bps while lifting SMB adoption.",
      rubricKeywords: ["risk", "fraud", "adoption", "threshold", "margin"],
      exhibits: [{ exhibitId: "PM-09-EX1", title: "Loss Curve", format: "financial_bridge", metrics: [{ label: "Loss Rate", value: "27 bps", trend: "up" }, { label: "Payout Adoption", value: "41%", trend: "up" }], notes: "Day-1 accounts drive 60% loss." }],
    },
    {
      caseId: "PM-10",
      pack: "PM_PRODUCT_SENSE",
      title: "Healthcare Portal Patient Scheduling",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Streamline mobile appointment rebooking to cut clinic no-shows by 20% while adhering to accessibility guidelines.",
      rubricKeywords: ["accessibility", "no-show", "workflow", "reminder", "metric"],
      exhibits: [{ exhibitId: "PM-10-EX1", title: "Booking Funnel", format: "metrics_table", metrics: [{ label: "No-Show Rate", value: "16.5%", trend: "flat" }, { label: "Reschedule Taps", value: "9", trend: "up" }], notes: "Older cohorts prefer SMS links." }],
    },
    {
      caseId: "PM-11",
      pack: "PM_PRODUCT_SENSE",
      title: "Developer API Rate-Limit Experience",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Redesign quota visibility and upgrade prompts so developers recover gracefully from HTTP 429 bursts.",
      rubricKeywords: ["quota", "developer", "retry", "upgrade", "telemetry"],
      exhibits: [{ exhibitId: "PM-11-EX1", title: "429 Tickets", format: "chart_series", metrics: [{ label: "Support Vol", value: "+38%", trend: "up" }, { label: "Self-Serve Upgrade", value: "12%", trend: "flat" }], notes: "Headers lack reset guidance." }],
    },
    {
      caseId: "PM-12",
      pack: "PM_PRODUCT_SENSE",
      title: "EdTech Course Completion Interventions",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Increase 6-week cohort completion from 22% to 38% using peer accountability and micro-milestones.",
      rubricKeywords: ["cohort", "retention", "milestone", "engagement", "experiment"],
      exhibits: [{ exhibitId: "PM-12-EX1", title: "Week Decay", format: "chart_series", metrics: [{ label: "Week 2 Drop", value: "44%", trend: "down" }, { label: "Peer Match Lift", value: "+9%", trend: "up" }], notes: "Solo learners stall at module 3." }],
    },
    {
      caseId: "PM-13",
      pack: "PM_PRODUCT_SENSE",
      title: "Travel App Flexible Date Discovery",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Launch a flexible-date price calendar for price-sensitive leisure travelers without slowing search P95 latency.",
      rubricKeywords: ["latency", "discovery", "cache", "conversion", "segment"],
      exhibits: [{ exhibitId: "PM-13-EX1", title: "Search P95", format: "metrics_table", metrics: [{ label: "P95 Latency", value: "1.9s", trend: "up" }, { label: "Flex Intent", value: "37%", trend: "up" }], notes: "Fan-out queries spike origin cost." }],
    },
    {
      caseId: "PM-14",
      pack: "PM_PRODUCT_SENSE",
      title: "AI Copilot Hallucination Guardrail UX",
      difficulty: "principal",
      durationMin: 40,
      prompt: "Define citation confidence UI and human-in-the-loop fallback triggers for an enterprise legal drafting copilot.",
      rubricKeywords: ["citation", "trust", "fallback", "accuracy", "guardrail"],
      exhibits: [{ exhibitId: "PM-14-EX1", title: "Trust Audit", format: "metrics_table", metrics: [{ label: "Citation Error", value: "4.2%", trend: "down" }, { label: "Review Time", value: "18m", trend: "flat" }], notes: "Lawyers reject opaque confidence." }],
    },
    {
      caseId: "PM-15",
      pack: "PM_PRODUCT_SENSE",
      title: "Multi-Product Suite Cross-Sell Architecture",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Increase attach rate of analytics add-on inside a core CRM product from 14% to 25% without hurting NPS.",
      rubricKeywords: ["attach", "cross-sell", "nps", "value", "rollout"],
      exhibits: [{ exhibitId: "PM-15-EX1", title: "Suite Attach", format: "financial_bridge", metrics: [{ label: "Attach Rate", value: "14.1%", trend: "flat" }, { label: "Expansion NRR", value: "118%", trend: "up" }], notes: "In-app banners drive dismissals." }],
    },
  ],
  CLINICAL_OSCE: [
    {
      caseId: "MED-01",
      pack: "CLINICAL_OSCE",
      title: "Acute Chest Pain Triage",
      difficulty: "senior",
      durationMin: 20,
      prompt: "Evaluate a 58-year-old presenting with substernal chest pressure radiating to the left jaw; outline immediate workup and stabilization.",
      rubricKeywords: ["ecg", "troponin", "aspirin", "differential", "escalation"],
      exhibits: [{ exhibitId: "MED-01-EX1", title: "Triage Vitals", format: "clinical_vitals", metrics: [{ label: "BP", value: "148/92", trend: "up" }, { label: "HR", value: "104 bpm", trend: "up" }], notes: "SpO2 95% on room air, diaphoretic." }],
    },
    {
      caseId: "MED-02",
      pack: "CLINICAL_OSCE",
      title: "Pediatric Febrile Seizure Counseling",
      difficulty: "standard",
      durationMin: 15,
      prompt: "Assess a 22-month-old post-ictal after a brief generalized seizure with fever and counsel anxious caregivers on return precautions.",
      rubricKeywords: ["meningitis", "reassurance", "red flag", "airway", "follow-up"],
      exhibits: [{ exhibitId: "MED-02-EX1", title: "Pediatric Vitals", format: "clinical_vitals", metrics: [{ label: "Temp", value: "39.1C", trend: "up" }, { label: "RR", value: "26/min", trend: "flat" }], notes: "Interactive after 10 minutes." }],
    },
    {
      caseId: "MED-03",
      pack: "CLINICAL_OSCE",
      title: "Sepsis Early Recognition & Bundle",
      difficulty: "principal",
      durationMin: 20,
      prompt: "Manage a 74-year-old nursing home resident with acute confusion, hypotension, and suspected urosepsis inside the first hour.",
      rubricKeywords: ["lactate", "cultures", "antibiotics", "fluids", "vasopressor"],
      exhibits: [{ exhibitId: "MED-03-EX1", title: "Sepsis Panel", format: "clinical_vitals", metrics: [{ label: "Lactate", value: "4.6 mmol/L", trend: "up" }, { label: "MAP", value: "58 mmHg", trend: "down" }], notes: "Pending blood culture draw." }],
    },
    {
      caseId: "MED-04",
      pack: "CLINICAL_OSCE",
      title: "Uncontrolled Type 2 Diabetes Adjustment",
      difficulty: "standard",
      durationMin: 20,
      prompt: "Review medication adherence, renal function, and lifestyle barriers for a patient with HbA1c 9.8% and stage 3a CKD.",
      rubricKeywords: ["sglt2", "metformin", "adherence", "renal", "hypoglycemia"],
      exhibits: [{ exhibitId: "MED-04-EX1", title: "Metabolic Labs", format: "metrics_table", metrics: [{ label: "HbA1c", value: "9.8%", trend: "up" }, { label: "eGFR", value: "52", trend: "down" }], notes: "Reports skipping evening dose." }],
    },
    {
      caseId: "MED-05",
      pack: "CLINICAL_OSCE",
      title: "Acute Asthma Exacerbation Step-Up",
      difficulty: "standard",
      durationMin: 15,
      prompt: "Deliver bronchodilator and steroid plan for a 24-year-old with speaking-in-phrases dyspnea and peak flow 42% predicted.",
      rubricKeywords: ["albuterol", "steroid", "oxygen", "peak flow", "intubation"],
      exhibits: [{ exhibitId: "MED-05-EX1", title: "Respiratory Status", format: "clinical_vitals", metrics: [{ label: "PEF", value: "42% pred", trend: "down" }, { label: "SpO2", value: "90%", trend: "down" }], notes: "Bilateral expiratory wheeze." }],
    },
    {
      caseId: "MED-06",
      pack: "CLINICAL_OSCE",
      title: "Post-Operative Fever Day 3",
      difficulty: "senior",
      durationMin: 20,
      prompt: "Structure a focused bedside evaluation for a 52-year-old with T 38.6C 72 hours after abdominal laparotomy.",
      rubricKeywords: ["wound", "pneumonia", "dvt", "urine", "differential"],
      exhibits: [{ exhibitId: "MED-06-EX1", title: "Post-Op Vitals", format: "clinical_vitals", metrics: [{ label: "Temp", value: "38.6C", trend: "up" }, { label: "WBC", value: "14.2k", trend: "up" }], notes: "Mild incisional erythema." }],
    },
    {
      caseId: "MED-07",
      pack: "CLINICAL_OSCE",
      title: "Acute Stroke Window Assessment",
      difficulty: "principal",
      durationMin: 25,
      prompt: "Coordinate last-known-well confirmation, non-contrast CT, and thrombolysis eligibility for sudden right hemiparesis.",
      rubricKeywords: ["ct", "nihss", "thrombolysis", "glucose", "blood pressure"],
      exhibits: [{ exhibitId: "MED-07-EX1", title: "Stroke Metrics", format: "clinical_vitals", metrics: [{ label: "LKW", value: "75 min", trend: "flat" }, { label: "BP", value: "194/106", trend: "up" }], notes: "Point-of-care glucose 112." }],
    },
    {
      caseId: "MED-08",
      pack: "CLINICAL_OSCE",
      title: "Breaking Serious News Empathy Station",
      difficulty: "standard",
      durationMin: 15,
      prompt: "Communicate biopsy findings suspicious for malignancy using a structured empathy framework and confirm next steps.",
      rubricKeywords: ["spikes", "empathy", "perception", "support", "plan"],
      exhibits: [{ exhibitId: "MED-08-EX1", title: "Pathology Summary", format: "metrics_table", metrics: [{ label: "Stage", value: "Pending PET", trend: "flat" }, { label: "Companion", value: "Spouse present", trend: "flat" }], notes: "Allow silent pause after news." }],
    },
    {
      caseId: "MED-09",
      pack: "CLINICAL_OSCE",
      title: "Hyponatremia Overcorrection Prevention",
      difficulty: "principal",
      durationMin: 25,
      prompt: "Prioritize diagnostic workup and safe sodium correction ceilings for symptomatic serum Na 114 mEq/L.",
      rubricKeywords: ["osmolality", "correction", "ods", "siadh", "monitoring"],
      exhibits: [{ exhibitId: "MED-09-EX1", title: "Electrolytes", format: "metrics_table", metrics: [{ label: "Serum Na", value: "114", trend: "down" }, { label: "Urine Osm", value: "540", trend: "up" }], notes: "Cap rise at 6-8 mEq/L/24h." }],
    },
    {
      caseId: "MED-10",
      pack: "CLINICAL_OSCE",
      title: "Major Depressive Disorder Risk Screen",
      difficulty: "senior",
      durationMin: 20,
      prompt: "Perform a compassionate safety assessment, screen for bipolar history, and discuss first-line treatment options.",
      rubricKeywords: ["safety", "screening", "bipolar", "therapy", "follow-up"],
      exhibits: [{ exhibitId: "MED-10-EX1", title: "PHQ-9 Trend", format: "chart_series", metrics: [{ label: "PHQ-9", value: "17", trend: "up" }, { label: "Sleep", value: "4 hrs", trend: "down" }], notes: "Confirm protective factors." }],
    },
    {
      caseId: "MED-11",
      pack: "CLINICAL_OSCE",
      title: "Acute Upper GI Bleed Stabilization",
      difficulty: "senior",
      durationMin: 20,
      prompt: "Resuscitate a patient with melena, tachycardia, and cirrhosis history; outline endoscopic timing and prophylaxis.",
      rubricKeywords: ["iv access", "ppi", "octreotide", "antibiotic", "endoscopy"],
      exhibits: [{ exhibitId: "MED-11-EX1", title: "Hemodynamics", format: "clinical_vitals", metrics: [{ label: "Hgb", value: "7.1 g/dL", trend: "down" }, { label: "HR", value: "118 bpm", trend: "up" }], notes: "Restrictive transfusion target." }],
    },
    {
      caseId: "MED-12",
      pack: "CLINICAL_OSCE",
      title: "First-Trimester Vaginal Bleeding",
      difficulty: "standard",
      durationMin: 15,
      prompt: "Evaluate an 8-week pregnant patient with spotting and unilateral pelvic pain; prioritize ruling out ectopic pregnancy.",
      rubricKeywords: ["ectopic", "ultrasound", "hcg", "rh status", "precautions"],
      exhibits: [{ exhibitId: "MED-12-EX1", title: "OB Labs", format: "metrics_table", metrics: [{ label: "Beta-hCG", value: "2450", trend: "flat" }, { label: "Rh", value: "Negative", trend: "flat" }], notes: "BP stable, mild rebound." }],
    },
    {
      caseId: "MED-13",
      pack: "CLINICAL_OSCE",
      title: "Polypharmacy Deprescribing Review",
      difficulty: "standard",
      durationMin: 20,
      prompt: "Identify high-risk fall contributors in an 81-year-old on 11 medications and propose a shared deprescribing schedule.",
      rubricKeywords: ["beers", "falls", "anticholinergic", "taper", "shared decision"],
      exhibits: [{ exhibitId: "MED-13-EX1", title: "Med Reconciliation", format: "metrics_table", metrics: [{ label: "Active Meds", value: "11", trend: "up" }, { label: "Falls (6m)", value: "3", trend: "up" }], notes: "Sedative-hypnotic at bedtime." }],
    },
    {
      caseId: "MED-14",
      pack: "CLINICAL_OSCE",
      title: "Diabetic Ketoacidosis Potassium Gate",
      difficulty: "principal",
      durationMin: 25,
      prompt: "Sequence IV fluids, electrolyte repletion, and insulin initiation in DKA with initial serum K+ of 3.1 mEq/L.",
      rubricKeywords: ["potassium", "insulin", "anion gap", "fluids", "bicarbonate"],
      exhibits: [{ exhibitId: "MED-14-EX1", title: "DKA Panel", format: "clinical_vitals", metrics: [{ label: "K+", value: "3.1 mEq/L", trend: "down" }, { label: "Anion Gap", value: "24", trend: "up" }], notes: "Hold insulin until K >= 3.3." }],
    },
    {
      caseId: "MED-15",
      pack: "CLINICAL_OSCE",
      title: "Antimicrobial Stewardship Handover",
      difficulty: "standard",
      durationMin: 15,
      prompt: "Recommend targeted de-escalation after 48-hour culture results show susceptible E. coli bacteremia.",
      rubricKeywords: ["culture", "de-escalation", "duration", "iv-to-po", "stewardship"],
      exhibits: [{ exhibitId: "MED-15-EX1", title: "Microbiology", format: "metrics_table", metrics: [{ label: "Pathogen", value: "E. coli", trend: "flat" }, { label: "Afebrile", value: "36 hrs", trend: "up" }], notes: "Narrow from broad carbapenem." }],
    },
  ],
  MBB_CONSULTING: [
    {
      caseId: "MBB-01",
      pack: "MBB_CONSULTING",
      title: "Regional Grocery Margin Turnaround",
      difficulty: "senior",
      durationMin: 35,
      prompt: "EBITDA dropped 280 bps despite 4% revenue growth; build a hypothesis tree separating mix, shrink, and labor inflation.",
      rubricKeywords: ["ebitda", "mix", "shrink", "pricing", "roadmap"],
      exhibits: [{ exhibitId: "MBB-01-EX1", title: "EBITDA Bridge", format: "financial_bridge", metrics: [{ label: "Gross Margin", value: "-190 bps", trend: "down" }, { label: "Labor Cost", value: "+90 bps", trend: "up" }], notes: "Fresh produce waste doubled." }],
    },
    {
      caseId: "MBB-02",
      pack: "MBB_CONSULTING",
      title: "SaaS Enterprise Expansion Market Entry",
      difficulty: "principal",
      durationMin: 40,
      prompt: "Size the DACH industrial SaaS opportunity and recommend build, partner, or acquire with 24-month payback criteria.",
      rubricKeywords: ["tam", "cac", "payback", "acquire", "risk"],
      exhibits: [{ exhibitId: "MBB-02-EX1", title: "Market Sizing", format: "financial_bridge", metrics: [{ label: "SAM", value: "$620M", trend: "up" }, { label: "Win Rate", value: "19%", trend: "flat" }], notes: "Local compliance adds 6 mo." }],
    },
    {
      caseId: "MBB-03",
      pack: "MBB_CONSULTING",
      title: "Airline Auxiliary Revenue Optimization",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Identify $85M in incremental annual ancillary revenue from seat selection, bags, and lounge passes.",
      rubricKeywords: ["elasticity", "bundle", "yield", "segment", "pilot"],
      exhibits: [{ exhibitId: "MBB-03-EX1", title: "Ancillary Mix", format: "metrics_table", metrics: [{ label: "Rev/Pax", value: "$18.40", trend: "flat" }, { label: "Seat Attach", value: "27%", trend: "up" }], notes: "Low attach on short-haul." }],
    },
    {
      caseId: "MBB-04",
      pack: "MBB_CONSULTING",
      title: "Pharma Patent Cliff Portfolio Defense",
      difficulty: "principal",
      durationMin: 45,
      prompt: "Evaluate lifecycle management, licensing, and cost restructuring ahead of a $1.4B exclusivity loss in 30 months.",
      rubricKeywords: ["npv", "pipeline", "licensing", "margin", "mitigation"],
      exhibits: [{ exhibitId: "MBB-04-EX1", title: "Revenue Cliff", format: "financial_bridge", metrics: [{ label: "At-Risk Rev", value: "$1.4B", trend: "down" }, { label: "Phase 3 Prob", value: "62%", trend: "flat" }], notes: "Generic entry cuts price 70%." }],
    },
    {
      caseId: "MBB-05",
      pack: "MBB_CONSULTING",
      title: "EV Battery Plant Site Selection",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Compare three North American sites across incentives, grid power cost, logistics proximity, and talent availability.",
      rubricKeywords: ["capex", "opex", "incentive", "logistics", "sensitivity"],
      exhibits: [{ exhibitId: "MBB-05-EX1", title: "Site Matrix", format: "metrics_table", metrics: [{ label: "Power $/kWh", value: "$0.068", trend: "down" }, { label: "Subsidy NPV", value: "$240M", trend: "up" }], notes: "Rail spur cuts inbound freight." }],
    },
    {
      caseId: "MBB-06",
      pack: "MBB_CONSULTING",
      title: "Retail Bank Branch Footprint Right-Sizing",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Recommend which 35% of branches to consolidate while preserving high-net-worth deposit retention above 92%.",
      rubricKeywords: ["retention", "deposit", "digital", "cost", "transition"],
      exhibits: [{ exhibitId: "MBB-06-EX1", title: "Branch Economics", format: "chart_series", metrics: [{ label: "Footfall", value: "-42%", trend: "down" }, { label: "Digital Mix", value: "78%", trend: "up" }], notes: "Wealth desks drive 64% margin." }],
    },
    {
      caseId: "MBB-07",
      pack: "MBB_CONSULTING",
      title: "Specialty Logistics Network Consolidation",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Calculate breakeven utilization to merge 6 regional cold-chain hubs into 3 automated distribution centers.",
      rubricKeywords: ["utilization", "breakeven", "capex", "sla", "inventory"],
      exhibits: [{ exhibitId: "MBB-07-EX1", title: "Hub Load", format: "metrics_table", metrics: [{ label: "Avg Load", value: "56%", trend: "flat" }, { label: "Auto Savings", value: "$19M/yr", trend: "up" }], notes: "Maintain 24h cold-chain SLA." }],
    },
    {
      caseId: "MBB-08",
      pack: "MBB_CONSULTING",
      title: "Streaming Bundle Churn Containment",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Model whether bundling sports rights lowers monthly churn enough to offset rising content amortization.",
      rubricKeywords: ["churn", "ltv", "cac", "bundle", "breakeven"],
      exhibits: [{ exhibitId: "MBB-08-EX1", title: "Sub Economics", format: "financial_bridge", metrics: [{ label: "Monthly Churn", value: "4.9%", trend: "up" }, { label: "Rights Cost", value: "$180M", trend: "up" }], notes: "Off-season drop risk persists." }],
    },
    {
      caseId: "MBB-09",
      pack: "MBB_CONSULTING",
      title: "PE Commercial Due Diligence: Dental DSO",
      difficulty: "principal",
      durationMin: 40,
      prompt: "Assess same-store growth sustainability and roll-up synergy multiples for a 45-clinic dental platform acquisition.",
      rubricKeywords: ["multiple", "synergy", "growth", "retention", "downside"],
      exhibits: [{ exhibitId: "MBB-09-EX1", title: "Clinic Cohorts", format: "chart_series", metrics: [{ label: "SSG", value: "6.4%", trend: "up" }, { label: "Dentist Churn", value: "11%", trend: "up" }], notes: "Hygiene backlog drives FY26." }],
    },
    {
      caseId: "MBB-10",
      pack: "MBB_CONSULTING",
      title: "Insurer Claims Automation Business Case",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Prioritize auto-adjudication waves to reduce loss adjustment expense by 18% without raising leakage.",
      rubricKeywords: ["automation", "leakage", "roi", "wave", "governance"],
      exhibits: [{ exhibitId: "MBB-10-EX1", title: "Claims Mix", format: "metrics_table", metrics: [{ label: "Simple Claims", value: "61%", trend: "flat" }, { label: "Leakage", value: "2.1%", trend: "flat" }], notes: "Human QA audit on 5% sample." }],
    },
    {
      caseId: "MBB-11",
      pack: "MBB_CONSULTING",
      title: "B2B Industrial Pricing Waterfall Audit",
      difficulty: "senior",
      durationMin: 35,
      prompt: "Recover 220 bps of realized price leakage across off-invoice rebates, freight waivers, and discretionary discounts.",
      rubricKeywords: ["waterfall", "rebate", "discount", "governance", "margin"],
      exhibits: [{ exhibitId: "MBB-11-EX1", title: "Pocket Price", format: "financial_bridge", metrics: [{ label: "List to Pocket", value: "-14.2%", trend: "down" }, { label: "Freight Waiver", value: "3.1%", trend: "up" }], notes: "Unapproved reps give 8% off." }],
    },
    {
      caseId: "MBB-12",
      pack: "MBB_CONSULTING",
      title: "Hospital Operating Room Throughput Lift",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Increase surgical block utilization from 67% to 78% by addressing turnover delays and first-case late starts.",
      rubricKeywords: ["utilization", "turnover", "scheduling", "bottleneck", "incentive"],
      exhibits: [{ exhibitId: "MBB-12-EX1", title: "OR Delays", format: "metrics_table", metrics: [{ label: "On-Time Start", value: "58%", trend: "down" }, { label: "Turnover", value: "44 min", trend: "up" }], notes: "Sterile processing queues peak." }],
    },
    {
      caseId: "MBB-13",
      pack: "MBB_CONSULTING",
      title: "Grid-Scale Solar Storage Economics",
      difficulty: "principal",
      durationMin: 40,
      prompt: "Determine optimal 4-hour battery sizing to maximize peak-arbitrage IRR under volatile evening spot prices.",
      rubricKeywords: ["irr", "arbitrage", "capex", "degradation", "policy"],
      exhibits: [{ exhibitId: "MBB-13-EX1", title: "Dispatch Spread", format: "chart_series", metrics: [{ label: "Peak Spread", value: "$94/MWh", trend: "up" }, { label: "Cycle Loss", value: "2.3%/yr", trend: "flat" }], notes: "ITC credit lifts IRR 310 bps." }],
    },
    {
      caseId: "MBB-14",
      pack: "MBB_CONSULTING",
      title: "Consumer Brand Direct-to-Retail Pivot",
      difficulty: "standard",
      durationMin: 30,
      prompt: "Quantify wholesale margin dilution vs. paid-media CAC savings when entering 800 national specialty stores.",
      rubricKeywords: ["wholesale", "cac", "margin", "channel", "cannibalization"],
      exhibits: [{ exhibitId: "MBB-14-EX1", title: "Channel P&L", format: "financial_bridge", metrics: [{ label: "DTC CAC", value: "$52", trend: "up" }, { label: "Wholesale GM", value: "48%", trend: "down" }], notes: "Protect hero SKUs online." }],
    },
    {
      caseId: "MBB-15",
      pack: "MBB_CONSULTING",
      title: "Telecom 5G Capex Allocation Framework",
      difficulty: "principal",
      durationMin: 40,
      prompt: "Rank 12 metro markets for mid-band densification using ARPU uplift, churn sensitivity, and tower lease terms.",
      rubricKeywords: ["arpu", "capex", "roic", "churn", "prioritization"],
      exhibits: [{ exhibitId: "MBB-15-EX1", title: "Market Tiers", format: "metrics_table", metrics: [{ label: "Tier 1 ROIC", value: "16.8%", trend: "up" }, { label: "Tier 3 ROIC", value: "7.2%", trend: "down" }], notes: "Defer rural buildout 18 mo." }],
    },
  ],
};

export const CreateDomainCaseStudySchema = z.object({
  verticalPack: VerticalPackSchema,
  caseId: z.string().trim().min(3).max(32).optional(),
  candidateAnalysis: z.string().trim().min(10).max(12_000),
  elapsedMin: z.number().min(0).max(180).default(15),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchDomainCaseStudySchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["IN_PROGRESS", "SUBMITTED", "GRADED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateDomainCaseStudyInput = z.infer<typeof CreateDomainCaseStudySchema>;

export interface DomainCaseStudyResult {
  readonly verticalPack: VerticalPack;
  readonly packCatalogCount: number;
  readonly totalCatalogCases: number;
  readonly selectedCase: CaseDefinition;
  readonly timerRemainingMin: number;
  readonly timerExpired: boolean;
  readonly rubricScorePct: number;
  readonly structureScorePct: number;
  readonly matchedKeywords: readonly string[];
  readonly missingKeywords: readonly string[];
  readonly caseSnapshotSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F57HandlerDeps {
  readonly repo?: FeatureStateRepository<
    DomainCaseStudySimRow,
    { readonly verticalPack: string; readonly packCatalogCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function getPackCatalog(pack: VerticalPack): readonly CaseDefinition[] {
  return CASE_STUDY_CATALOG[pack];
}

export function evaluateDomainCaseStudy(
  input: CreateDomainCaseStudyInput,
  degraded: boolean,
): DomainCaseStudyResult {
  const catalog = CASE_STUDY_CATALOG[input.verticalPack];
  const selectedCase =
    (input.caseId ? catalog.find((c) => c.caseId === input.caseId) : undefined) ?? catalog[0]!;

  const analysisLower = input.candidateAnalysis.toLowerCase();
  const matchedKeywords = selectedCase.rubricKeywords.filter((kw) =>
    analysisLower.includes(kw.toLowerCase()),
  );
  const missingKeywords = selectedCase.rubricKeywords.filter(
    (kw) => !analysisLower.includes(kw.toLowerCase()),
  );

  const keywordCoveragePct = Math.round(
    (matchedKeywords.length / selectedCase.rubricKeywords.length) * 100,
  );
  const wordCount = input.candidateAnalysis.split(/\s+/).filter(Boolean).length;
  const structureScorePct = Math.min(100, 35 + Math.min(45, wordCount) + (input.candidateAnalysis.includes(":") ? 20 : 0));

  const timerRemainingMin = Math.max(0, Number((selectedCase.durationMin - input.elapsedMin).toFixed(2)));
  const timerExpired = input.elapsedMin > selectedCase.durationMin;
  const pacingPenalty = timerExpired ? 10 : 0;
  const rubricScorePct = Math.max(
    0,
    Math.min(100, Math.round(keywordCoveragePct * 0.7 + structureScorePct * 0.3) - pacingPenalty),
  );

  const totalCatalogCases =
    CASE_STUDY_CATALOG.PM_PRODUCT_SENSE.length +
    CASE_STUDY_CATALOG.CLINICAL_OSCE.length +
    CASE_STUDY_CATALOG.MBB_CONSULTING.length;

  const caseSnapshotSha256 = sha256Hex(
    `${input.verticalPack}|${selectedCase.caseId}|${catalog.length}|${rubricScorePct}`,
  );

  return {
    verticalPack: input.verticalPack,
    packCatalogCount: catalog.length,
    totalCatalogCases,
    selectedCase,
    timerRemainingMin,
    timerExpired,
    rubricScorePct,
    structureScorePct,
    matchedKeywords,
    missingKeywords,
    caseSnapshotSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F57HandlerDeps) {
  return deps?.repo ?? new PrismaDomainCaseStudySimRepository();
}

function getLedger(deps?: F57HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F57HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: DomainCaseStudySimRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    verticalPack: row.verticalPack,
    packCatalogCount: row.packCatalogCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF57List(
  request: Request,
  deps?: F57HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F57_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F57_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      catalogSummary: {
        PM_PRODUCT_SENSE: CASE_STUDY_CATALOG.PM_PRODUCT_SENSE.length,
        CLINICAL_OSCE: CASE_STUDY_CATALOG.CLINICAL_OSCE.length,
        MBB_CONSULTING: CASE_STUDY_CATALOG.MBB_CONSULTING.length,
      },
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF57Create(
  request: Request,
  deps?: F57HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for domain case-study sim" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateDomainCaseStudySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid domain case-study simulation payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted case-study simulation cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F57_EVENT_TYPE, F57_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateDomainCaseStudy(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "GRADED";
  const auditChecksum = computeChainedAuditChecksum(
    F57_GENESIS_CHECKSUM,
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
    verticalPack: result.verticalPack,
    packCatalogCount: result.packCatalogCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F57_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F57_EVENT_TYPE, F57_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF57Get(
  request: Request,
  id: string,
  deps?: F57HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Domain case-study simulation not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF57Patch(
  request: Request,
  id: string,
  deps?: F57HandlerDeps,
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

  const parsed = PatchDomainCaseStudySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid domain case-study simulation patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Domain case-study simulation not found" } }, 404);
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

  const event = buildCloudEvent(F57_EVENT_TYPE, F57_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF57Delete(
  request: Request,
  id: string,
  deps?: F57HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Domain case-study simulation not found" } }, 404);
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

export async function handleF57Stream(
  request: Request,
  id: string,
  deps?: F57HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Domain case-study simulation not found" } }, 404);
  }

  const event = buildCloudEvent(F57_EVENT_TYPE, F57_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
