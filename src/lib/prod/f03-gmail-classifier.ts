import "server-only";

import { randomUUID } from "node:crypto";

import type { NextResponse } from "next/server";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import {
  authenticateAndAuthorize,
  type AuthenticatedPrincipal,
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
  type CloudEventEnvelope,
} from "@/lib/prod/batch01-kernel";
import {
  PrismaGmailStageSyncRepository,
  PrismaUsageLedgerRepository,
  type FeatureStateRepository,
  type GmailSyncRow,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";

export const F03_FEATURE_CODE = "R06-F03";
export const F03_CLOUDEVENT_TYPE = "com.vitatalent.r06.gmail_auto_stage_classifier.v1";
export const F03_CLOUDEVENT_SOURCE = "/api/v2/prod/gmail-classifier";

export const RECRUITING_STAGES = [
  "APPLIED",
  "RECRUITER_SCREEN",
  "TECHNICAL_INTERVIEW",
  "ONSITE_LOOP",
  "OFFER",
  "REJECTED",
  "WITHDRAWN",
  "UNCLASSIFIED",
] as const;

export type RecruitingStage = (typeof RECRUITING_STAGES)[number];

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "coach", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "coach", "member"];
const DELETE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const GENESIS_CHECKSUM = "GENESIS";

export const VectorClockSchema = z.record(
  z.string().min(1).max(64),
  z.number().int().nonnegative(),
);

export const CrdtDeltaSchema = z.object({
  key: z.string().min(1).max(128),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  lamport: z.number().int().nonnegative(),
  nodeId: z.string().min(1).max(64),
  tombstone: z.boolean().optional().default(false),
  vectorClock: VectorClockSchema.optional(),
});

export const GmailMessageInputSchema = z.object({
  messageId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  sender: z.string().min(3).max(320),
  subject: z.string().min(1).max(500),
  snippet: z.string().max(4000).optional().default(""),
  bodyText: z.string().max(20_000).optional(),
  receivedAt: z.string().datetime().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional().default([]),
});

export const CreateGmailSyncSchema = z.object({
  applicationId: z.string().min(1).max(128),
  companyName: z.string().min(1).max(200),
  roleTitle: z.string().min(1).max(200).optional(),
  message: GmailMessageInputSchema,
  nodeId: z.string().min(1).max(64).optional().default("gmail-sync-primary"),
  lamportClock: z.number().int().nonnegative().optional().default(1),
  vectorClock: VectorClockSchema.optional().default({}),
  deltas: z.array(CrdtDeltaSchema).max(200).optional().default([]),
  targetTenantId: z.string().min(1).max(128).optional(),
  simulateDegraded: z.boolean().optional().default(false),
});

export const UpdateGmailSyncSchema = z.object({
  expectedVersion: z.number().int().positive(),
  applicationId: z.string().min(1).max(128).optional(),
  companyName: z.string().min(1).max(200).optional(),
  roleTitle: z.string().min(1).max(200).optional(),
  message: GmailMessageInputSchema.optional(),
  manualStageOverride: z.enum(RECRUITING_STAGES).optional(),
  nodeId: z.string().min(1).max(64).optional().default("gmail-sync-primary"),
  lamportClock: z.number().int().nonnegative().optional(),
  vectorClock: VectorClockSchema.optional(),
  deltas: z.array(CrdtDeltaSchema).max(200).optional().default([]),
  compactSnapshot: z.boolean().optional().default(false),
  simulateDegraded: z.boolean().optional().default(false),
});

export type VectorClock = z.infer<typeof VectorClockSchema>;
export type CrdtDelta = z.infer<typeof CrdtDeltaSchema>;
export type GmailMessageInput = z.infer<typeof GmailMessageInputSchema>;
export type CreateGmailSyncInput = z.infer<typeof CreateGmailSyncSchema>;
export type UpdateGmailSyncInput = z.infer<typeof UpdateGmailSyncSchema>;

export interface CrdtEntry {
  readonly key: string;
  readonly value: string | number | boolean | null;
  readonly lamport: number;
  readonly nodeId: string;
  readonly tombstone: boolean;
}

export interface CrdtState {
  readonly lamportClock: number;
  readonly vectorClock: Record<string, number>;
  readonly entries: Record<string, CrdtEntry>;
  readonly compactedTombstones: number;
  readonly snapshotHash: string;
}

export type CausalRelation = "before" | "after" | "equal" | "concurrent";

export interface ReconcileResult {
  readonly state: CrdtState;
  readonly causalRelation: CausalRelation;
  readonly appliedCount: number;
  readonly rejectedCount: number;
  readonly conflictsResolved: number;
}

export interface ClassificationResult {
  readonly stage: RecruitingStage;
  readonly confidence: number;
  readonly matchedSignals: readonly string[];
  readonly stageScores: Record<RecruitingStage, number>;
  readonly atsVendorDetected: string | null;
  readonly classifierMode: "full_deterministic" | "degraded_subject_heuristic";
  readonly degradedFallbackUsed: boolean;
}

export interface GmailSyncResultPayload {
  readonly classification: ClassificationResult;
  readonly crdt: CrdtState;
  readonly causalRelation: CausalRelation;
  readonly manualOverrideApplied: boolean;
  readonly latencyMs: number;
}

export interface F03HandlerDeps {
  readonly repository?: FeatureStateRepository<
    GmailSyncRow,
    { stage: string; lamportClock: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly resilience?: TenantResilienceController;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly auditHmacKey?: Uint8Array;
}

const defaultResilienceController = new TenantResilienceController();

interface StageRule {
  readonly stage: Exclude<RecruitingStage, "UNCLASSIFIED">;
  readonly priority: number;
  readonly patterns: ReadonlyArray<{ readonly label: string; readonly regex: RegExp; readonly weight: number }>;
}

const STAGE_RULES: readonly StageRule[] = [
  {
    stage: "WITHDRAWN",
    priority: 70,
    patterns: [
      { label: "withdraw_application", regex: /\bwithdraw(?:n|ing)?\s+(?:my\s+)?(?:application|candidacy|from\s+consideration)\b/i, weight: 6 },
      { label: "withdrawn_status", regex: /\bapplication\s+(?:has\s+been\s+)?withdrawn\b/i, weight: 6 },
      { label: "accepted_another_offer", regex: /\baccepted\s+another\s+offer\b/i, weight: 7 },
      { label: "decided_not_to_proceed_candidate", regex: /\b(?:i|candidate)\s+(?:have\s+)?decided\s+not\s+to\s+proceed\b/i, weight: 5 },
      { label: "removed_at_request", regex: /\bremoved\s+from\s+consideration\s+at\s+your\s+request\b/i, weight: 5 },
    ],
  },
  {
    stage: "OFFER",
    priority: 65,
    patterns: [
      { label: "formal_offer", regex: /\b(?:formal|written|official|verbal)\s+offer\b/i, weight: 6 },
      { label: "offer_letter", regex: /\boffer\s+letter\b/i, weight: 6 },
      { label: "pleased_to_offer", regex: /\b(?:pleased|excited|thrilled|delighted)\s+to\s+(?:extend\s+an?\s+)?offer\b/i, weight: 6 },
      { label: "compensation_package", regex: /\bcompensation\s+package\b/i, weight: 4 },
      { label: "offer_details", regex: /\b(?:base\s+salary|sign-on\s+bonus|equity\s+grant|rsu\s+grant)\b/i, weight: 3 },
      { label: "job_offer", regex: /\bjob\s+offer\b/i, weight: 5 },
    ],
  },
  {
    stage: "REJECTED",
    priority: 60,
    patterns: [
      { label: "not_moving_forward", regex: /\b(?:not\s+moving\s+forward|not\s+be\s+moving\s+forward|decided\s+not\s+to\s+move\s+forward)\b/i, weight: 6 },
      { label: "regret_to_inform", regex: /\bregret\s+to\s+inform\b/i, weight: 5 },
      { label: "other_candidates", regex: /\b(?:pursue|pursuing|moving\s+forward\s+with)\s+other\s+candidates\b/i, weight: 6 },
      { label: "position_filled", regex: /\bposition\s+has\s+been\s+filled\b/i, weight: 5 },
      { label: "not_selected", regex: /\b(?:not\s+selected|will\s+not\s+be\s+proceeding|unable\s+to\s+offer)\b/i, weight: 5 },
      { label: "unfortunately_update", regex: /\bunfortunately\b.*\b(?:application|role|position|candidacy)\b/i, weight: 4 },
    ],
  },
  {
    stage: "ONSITE_LOOP",
    priority: 50,
    patterns: [
      { label: "onsite_interview", regex: /\b(?:virtual\s+)?on-?site\s+(?:interview|loop|round|day)\b/i, weight: 6 },
      { label: "final_round", regex: /\bfinal\s+(?:round|interview|loop)\b/i, weight: 5 },
      { label: "panel_interview", regex: /\bpanel\s+interview\b/i, weight: 5 },
      { label: "full_loop", regex: /\b(?:full|interview)\s+loop\b/i, weight: 5 },
      { label: "hiring_committee", regex: /\b(?:hiring\s+committee|executive\s+round|bar\s+raiser)\b/i, weight: 4 },
    ],
  },
  {
    stage: "TECHNICAL_INTERVIEW",
    priority: 40,
    patterns: [
      { label: "technical_interview", regex: /\btechnical\s+(?:interview|screen|assessment|round)\b/i, weight: 6 },
      { label: "coding_assessment", regex: /\b(?:coding\s+(?:challenge|interview|assessment|round)|live\s+coding|pair\s+programming)\b/i, weight: 5 },
      { label: "system_design", regex: /\bsystem\s+design\s+(?:interview|round|session)\b/i, weight: 5 },
      { label: "take_home", regex: /\btake-?home\s+(?:assignment|project|exercise|assessment)\b/i, weight: 5 },
      { label: "assessment_platform", regex: /\b(?:hackerrank|codesignal|codility|coderpad|karat)\b/i, weight: 4 },
    ],
  },
  {
    stage: "RECRUITER_SCREEN",
    priority: 30,
    patterns: [
      { label: "recruiter_screen", regex: /\brecruiter\s+(?:screen|call|chat)\b/i, weight: 6 },
      { label: "phone_screen", regex: /\b(?:phone|initial|introductory|intro)\s+(?:screen|call|chat)\b/i, weight: 5 },
      { label: "schedule_intro", regex: /\b(?:schedule|book)\s+a\s+(?:quick|brief|15-?min(?:ute)?|30-?min(?:ute)?)\s+(?:call|chat)\b/i, weight: 4 },
      { label: "talent_acquisition_chat", regex: /\b(?:talent\s+acquisition|recruiting\s+team)\b.*\b(?:chat|call|connect|availability)\b/i, weight: 4 },
    ],
  },
  {
    stage: "APPLIED",
    priority: 20,
    patterns: [
      { label: "thanks_for_applying", regex: /\bthank(?:s|\s+you)\s+for\s+applying\b/i, weight: 6 },
      { label: "application_received", regex: /\b(?:application\s+(?:received|confirmed|submitted)|we\s+received\s+your\s+application)\b/i, weight: 6 },
      { label: "application_confirmation", regex: /\bapplication\s+confirmation\b/i, weight: 5 },
      { label: "reviewing_application", regex: /\breviewing\s+your\s+application\b/i, weight: 4 },
    ],
  },
];

const ATS_VENDOR_PATTERNS: ReadonlyArray<{ readonly vendor: string; readonly regex: RegExp }> = [
  { vendor: "greenhouse", regex: /greenhouse\.io/i },
  { vendor: "lever", regex: /lever\.co/i },
  { vendor: "ashby", regex: /ashbyhq\.com/i },
  { vendor: "workday", regex: /myworkday(?:jobs)?\.com|workday\.com/i },
  { vendor: "icims", regex: /icims\.com/i },
  { vendor: "smartrecruiters", regex: /smartrecruiters\.com/i },
];

function detectAtsVendor(sender: string): string | null {
  for (const entry of ATS_VENDOR_PATTERNS) {
    if (entry.regex.test(sender)) {
      return entry.vendor;
    }
  }
  return null;
}

function createZeroScoreMap(): Record<RecruitingStage, number> {
  return {
    APPLIED: 0,
    RECRUITER_SCREEN: 0,
    TECHNICAL_INTERVIEW: 0,
    ONSITE_LOOP: 0,
    OFFER: 0,
    REJECTED: 0,
    WITHDRAWN: 0,
    UNCLASSIFIED: 0,
  };
}

/**
 * Pure deterministic Gmail Recruiting Stage Classifier.
 * Supports full weighted multi-field scoring and `< 500ms` degraded subject-only fallback.
 */
export function classifyGmailRecruitingStage(
  message: GmailMessageInput,
  degraded = false,
): ClassificationResult {
  const scores = createZeroScoreMap();
  const matchedSignals: string[] = [];
  const atsVendorDetected = detectAtsVendor(message.sender);

  const fields: ReadonlyArray<{ readonly name: string; readonly text: string; readonly multiplier: number }> =
    degraded
      ? [{ name: "subject", text: message.subject, multiplier: 2 }]
      : [
          { name: "subject", text: message.subject, multiplier: 2 },
          { name: "snippet", text: message.snippet ?? "", multiplier: 1.25 },
          { name: "body", text: message.bodyText ?? "", multiplier: 1 },
          { name: "labels", text: (message.labels ?? []).join(" "), multiplier: 1.5 },
        ];

  for (const rule of STAGE_RULES) {
    for (const pattern of rule.patterns) {
      for (const field of fields) {
        if (field.text.length > 0 && pattern.regex.test(field.text)) {
          scores[rule.stage] = Math.round((scores[rule.stage] + pattern.weight * field.multiplier) * 100) / 100;
          matchedSignals.push(`${rule.stage}:${pattern.label}@${field.name}`);
        }
      }
    }
  }

  // Disambiguate candidate withdrawal mentioning "another offer" from receiving an offer
  if (scores.WITHDRAWN > 0 && /accepted\s+another\s+offer/i.test(`${message.subject} ${message.snippet ?? ""} ${message.bodyText ?? ""}`)) {
    scores.OFFER = 0;
  }

  let bestStage: RecruitingStage = "UNCLASSIFIED";
  let bestScore = 0;
  let bestPriority = -1;

  for (const rule of STAGE_RULES) {
    const score = scores[rule.stage];
    if (score > bestScore || (score > 0 && score === bestScore && rule.priority > bestPriority)) {
      bestStage = rule.stage;
      bestScore = score;
      bestPriority = rule.priority;
    }
  }

  const totalScore = Object.values(scores).reduce((acc, v) => acc + v, 0);
  const confidence =
    bestStage === "UNCLASSIFIED"
      ? 0.2
      : Math.min(
          0.99,
          Math.round(
            (0.55 + (bestScore / Math.max(totalScore, 1)) * 0.35 + (atsVendorDetected ? 0.05 : 0) - (degraded ? 0.08 : 0)) *
              100,
          ) / 100,
        );

  return {
    stage: bestStage,
    confidence: Math.max(0.1, confidence),
    matchedSignals: Array.from(new Set(matchedSignals)).sort(),
    stageScores: scores,
    atsVendorDetected,
    classifierMode: degraded ? "degraded_subject_heuristic" : "full_deterministic",
    degradedFallbackUsed: degraded,
  };
}

export function compareVectorClocks(
  a: Record<string, number>,
  b: Record<string, number>,
): CausalRelation {
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  let aLessThanB = false;
  let aGreaterThanB = false;

  for (const key of keys) {
    const av = a[key] ?? 0;
    const bv = b[key] ?? 0;
    if (av < bv) aLessThanB = true;
    if (av > bv) aGreaterThanB = true;
  }

  if (!aLessThanB && !aGreaterThanB) return "equal";
  if (aLessThanB && !aGreaterThanB) return "before";
  if (aGreaterThanB && !aLessThanB) return "after";
  return "concurrent";
}

export function mergeVectorClocks(
  a: Record<string, number>,
  b: Record<string, number>,
): Record<string, number> {
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  const merged: Record<string, number> = {};
  for (const key of keys) {
    merged[key] = Math.max(a[key] ?? 0, b[key] ?? 0);
  }
  return merged;
}

export function computeCrdtSnapshotHash(
  lamportClock: number,
  vectorClock: Record<string, number>,
  entries: Record<string, CrdtEntry>,
): string {
  return sha256Hex(canonicalJson({ lamportClock, vectorClock, entries }));
}

export function createInitialCrdtState(
  nodeId: string,
  initialLamport = 1,
  initialVectorClock: Record<string, number> = {},
): CrdtState {
  const vectorClock = mergeVectorClocks(initialVectorClock, {
    [nodeId]: Math.max(initialVectorClock[nodeId] ?? 0, initialLamport),
  });
  const entries: Record<string, CrdtEntry> = {};
  return {
    lamportClock: initialLamport,
    vectorClock,
    entries,
    compactedTombstones: 0,
    snapshotHash: computeCrdtSnapshotHash(initialLamport, vectorClock, entries),
  };
}

function shouldIncomingDeltaWin(existing: CrdtEntry, incoming: CrdtEntry): boolean {
  if (incoming.lamport !== existing.lamport) {
    return incoming.lamport > existing.lamport;
  }
  if (incoming.nodeId !== existing.nodeId) {
    return incoming.nodeId > existing.nodeId;
  }
  if (incoming.tombstone !== existing.tombstone) {
    return incoming.tombstone;
  }
  return canonicalJson(incoming.value) > canonicalJson(existing.value);
}

/**
 * Conflict-free LWW-Element-Map delta reconciler with Lamport & vector-clock causal ordering.
 * Strictly commutative, associative, and idempotent across arbitrary delta delivery orders.
 */
export function reconcileLwwElementMap(
  base: CrdtState,
  incomingDeltas: readonly CrdtDelta[],
  incomingVectorClock?: Record<string, number>,
  incomingLamport?: number,
): ReconcileResult {
  let mergedVectorClock = incomingVectorClock
    ? mergeVectorClocks(base.vectorClock, incomingVectorClock)
    : { ...base.vectorClock };

  let maxLamport = Math.max(base.lamportClock, incomingLamport ?? 0);
  const nextEntries: Record<string, CrdtEntry> = { ...base.entries };

  let appliedCount = 0;
  let rejectedCount = 0;
  let conflictsResolved = 0;

  const causalRelation = incomingVectorClock
    ? compareVectorClocks(base.vectorClock, incomingVectorClock)
    : "equal";

  for (const delta of incomingDeltas) {
    maxLamport = Math.max(maxLamport, delta.lamport);
    mergedVectorClock = mergeVectorClocks(mergedVectorClock, {
      ...(delta.vectorClock ?? {}),
      [delta.nodeId]: Math.max(mergedVectorClock[delta.nodeId] ?? 0, delta.lamport),
    });

    const candidate: CrdtEntry = {
      key: delta.key,
      value: delta.tombstone ? null : delta.value,
      lamport: delta.lamport,
      nodeId: delta.nodeId,
      tombstone: Boolean(delta.tombstone),
    };

    const existing = nextEntries[delta.key];
    if (!existing) {
      nextEntries[delta.key] = candidate;
      appliedCount += 1;
      continue;
    }

    const identical =
      existing.lamport === candidate.lamport &&
      existing.nodeId === candidate.nodeId &&
      existing.tombstone === candidate.tombstone &&
      canonicalJson(existing.value) === canonicalJson(candidate.value);

    if (identical) {
      rejectedCount += 1;
      continue;
    }

    conflictsResolved += 1;
    if (shouldIncomingDeltaWin(existing, candidate)) {
      nextEntries[delta.key] = candidate;
      appliedCount += 1;
    } else {
      rejectedCount += 1;
    }
  }

  const sortedEntries: Record<string, CrdtEntry> = {};
  for (const key of Object.keys(nextEntries).sort()) {
    sortedEntries[key] = nextEntries[key]!;
  }

  const state: CrdtState = {
    lamportClock: maxLamport,
    vectorClock: mergedVectorClock,
    entries: sortedEntries,
    compactedTombstones: base.compactedTombstones,
    snapshotHash: computeCrdtSnapshotHash(maxLamport, mergedVectorClock, sortedEntries),
  };

  return {
    state,
    causalRelation,
    appliedCount,
    rejectedCount,
    conflictsResolved,
  };
}

/**
 * Deterministic CRDT snapshot compaction removing tombstoned keys at or below `safeLamportCutoff`.
 */
export function compactCrdtSnapshot(
  state: CrdtState,
  safeLamportCutoff: number = state.lamportClock,
): CrdtState {
  const retained: Record<string, CrdtEntry> = {};
  let removed = 0;

  for (const key of Object.keys(state.entries).sort()) {
    const entry = state.entries[key]!;
    if (entry.tombstone && entry.lamport <= safeLamportCutoff) {
      removed += 1;
      continue;
    }
    retained[key] = entry;
  }

  const compactedTombstones = state.compactedTombstones + removed;
  return {
    lamportClock: state.lamportClock,
    vectorClock: { ...state.vectorClock },
    entries: retained,
    compactedTombstones,
    snapshotHash: computeCrdtSnapshotHash(state.lamportClock, state.vectorClock, retained),
  };
}

function getRepository(
  deps?: F03HandlerDeps,
): FeatureStateRepository<GmailSyncRow, { stage: string; lamportClock: number }> {
  return deps?.repository ?? new PrismaGmailStageSyncRepository();
}

function getUsageLedger(deps?: F03HandlerDeps): ProdUsageLedgerRepository {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F03HandlerDeps): TenantResilienceController {
  return deps?.resilience ?? defaultResilienceController;
}

function rateLimitResponse(): NextResponse {
  return jsonNoStore(
    {
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message: "Tenant rate limit exceeded for Gmail Auto-Stage Classifier.",
      },
    },
    429,
    { "Retry-After": "1" },
  );
}

async function parseJsonBody(
  request: Request,
): Promise<{ readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly response: NextResponse }> {
  try {
    const raw = await request.text();
    if (raw.trim().length === 0) {
      return {
        ok: false,
        response: jsonNoStore(
          { error: { code: "INVALID_JSON", message: "Request body cannot be empty." } },
          400,
        ),
      };
    }
    return { ok: true, body: JSON.parse(raw) as unknown };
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

function extractResultPayload(row: GmailSyncRow): GmailSyncResultPayload | null {
  if (!row.resultJson || typeof row.resultJson !== "object") {
    return null;
  }
  return row.resultJson as GmailSyncResultPayload;
}

function buildSyncCloudEvent(
  row: GmailSyncRow,
  action: "created" | "updated" | "deleted" | "snapshot",
  latencyMs: number,
): CloudEventEnvelope<{
  readonly id: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly action: "created" | "updated" | "deleted" | "snapshot";
  readonly stage: string;
  readonly lamportClock: number;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly degradedFallbackUsed: boolean;
  readonly latencyMs: number;
}> {
  return buildCloudEvent(
    F03_CLOUDEVENT_TYPE,
    F03_CLOUDEVENT_SOURCE,
    `gmail-sync/${row.id}`,
    {
      id: row.id,
      tenantId: row.tenantId,
      actorId: row.actorId,
      action,
      stage: row.stage,
      lamportClock: row.lamportClock,
      version: row.version,
      status: row.status,
      auditChecksum: row.auditChecksum,
      degradedFallbackUsed: row.degradedFallbackUsed,
      latencyMs,
    },
  );
}

function formatSyncResponse(
  row: GmailSyncRow,
  event: CloudEventEnvelope<unknown>,
  latencyMs: number,
  extra?: Record<string, unknown>,
) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    stage: row.stage,
    lamportClock: row.lamportClock,
    version: row.version,
    payload: row.payloadJson,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    latencyMs,
    event,
    ...extra,
  };
}

async function guardAndRateLimit(
  request: Request,
  requiredRoles: readonly ProdRole[],
  deps?: F03HandlerDeps,
): Promise<
  | { readonly ok: true; readonly principal: AuthenticatedPrincipal }
  | { readonly ok: false; readonly response: NextResponse }
> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles,
    deps: deps?.authDeps,
  });
  if (!auth.ok) {
    return auth;
  }

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return { ok: false, response: rateLimitResponse() };
  }

  return auth;
}

export async function handleF03List(
  request: Request,
  deps?: F03HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const guard = await guardAndRateLimit(request, READ_ROLES, deps);
  if (!guard.ok) return guard.response;

  const url = new URL(request.url);
  const rawLimit = url.searchParams.get("limit");
  let limit = 50;
  if (rawLimit !== null) {
    const parsedLimit = Number(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      return jsonNoStore(
        { error: { code: "VALIDATION_ERROR", message: "Query parameter limit must be an integer between 1 and 100." } },
        400,
      );
    }
    limit = parsedLimit;
  }

  const repo = getRepository(deps);
  const rows = await repo.list(guard.principal.tenantId, limit);
  const latencyMs = measureLatencyMs(startMs);

  return jsonNoStore(
    {
      items: rows.map((row) => ({
        id: row.id,
        tenantId: row.tenantId,
        actorId: row.actorId,
        status: row.status,
        stage: row.stage,
        lamportClock: row.lamportClock,
        version: row.version,
        auditChecksum: row.auditChecksum,
        degradedFallbackUsed: row.degradedFallbackUsed,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
      count: rows.length,
      latencyMs,
    },
    200,
  );
}

export async function handleF03Create(
  request: Request,
  deps?: F03HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const guard = await guardAndRateLimit(request, WRITE_ROLES, deps);
  if (!guard.ok) return guard.response;

  const parsedJson = await parseJsonBody(request);
  if (!parsedJson.ok) return parsedJson.response;

  const parsed = CreateGmailSyncSchema.safeParse(parsedJson.body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Request payload failed schema validation.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== guard.principal.tenantId) {
    return jsonNoStore(
      {
        error: {
          code: "TENANT_MISMATCH",
          message: "Cross-tenant resource creation is forbidden.",
        },
      },
      403,
    );
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepository(deps);

  const existing = await repo.findByIdempotencyKey(guard.principal.tenantId, idempotencyKey);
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
            message: "Idempotency-Key was already used with a different request payload.",
          },
        },
        409,
      );
    }
    const latencyMs = measureLatencyMs(startMs);
    const event = buildSyncCloudEvent(existing, "snapshot", latencyMs);
    return jsonNoStore(
      formatSyncResponse(existing, event, latencyMs, { idempotentReplay: true }),
      200,
    );
  }

  const resilience = getResilience(deps);
  const degraded = input.simulateDegraded || resilience.isDegraded(guard.principal.tenantId);

  const classification = classifyGmailRecruitingStage(input.message, degraded);

  const baseCrdt = createInitialCrdtState(input.nodeId, input.lamportClock, input.vectorClock);
  const stageDelta: CrdtDelta = {
    key: "stage",
    value: classification.stage,
    lamport: Math.max(input.lamportClock, baseCrdt.lamportClock),
    nodeId: input.nodeId,
    tombstone: false,
  };
  const reconciled = reconcileLwwElementMap(
    baseCrdt,
    [stageDelta, ...input.deltas],
    input.vectorClock,
    input.lamportClock,
  );

  const status = degraded ? "DEGRADED_CLASSIFIED" : "CLASSIFIED";
  const auditChecksum = computeChainedAuditChecksum(
    GENESIS_CHECKSUM,
    guard.principal.tenantId,
    status,
    payloadHash,
    deps?.auditHmacKey,
  );

  const latencyMs = measureLatencyMs(startMs);
  const resultPayload: GmailSyncResultPayload = {
    classification,
    crdt: reconciled.state,
    causalRelation: reconciled.causalRelation,
    manualOverrideApplied: false,
    latencyMs,
  };

  const created = await repo.create({
    tenantId: guard.principal.tenantId,
    actorId: guard.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    stage: classification.stage,
    lamportClock: reconciled.state.lamportClock,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: resultPayload as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  const usageLedger = getUsageLedger(deps);
  await usageLedger.recordUsage({
    tenantId: guard.principal.tenantId,
    featureCode: F03_FEATURE_CODE,
    resourceId: created.id,
    actorId: guard.principal.actorId,
    unitsConsumed: 1,
  });

  resilience.recordSuccess(guard.principal.tenantId);

  const finalLatencyMs = measureLatencyMs(startMs);
  const event = buildSyncCloudEvent(created, "created", finalLatencyMs);
  return jsonNoStore(
    formatSyncResponse(created, event, finalLatencyMs, { idempotentReplay: false }),
    201,
  );
}

export async function handleF03Get(
  request: Request,
  id: string,
  deps?: F03HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const guard = await guardAndRateLimit(request, READ_ROLES, deps);
  if (!guard.ok) return guard.response;

  const trimmedId = id.trim();
  if (trimmedId.length === 0) {
    return jsonNoStore(
      { error: { code: "INVALID_ID", message: "Resource id is required." } },
      400,
    );
  }

  const repo = getRepository(deps);
  const row = await repo.findById(guard.principal.tenantId, trimmedId);
  if (!row || row.deletedAt !== null) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Gmail stage sync record not found." } },
      404,
    );
  }

  const latencyMs = measureLatencyMs(startMs);
  const event = buildSyncCloudEvent(row, "snapshot", latencyMs);
  return jsonNoStore(formatSyncResponse(row, event, latencyMs), 200);
}

export async function handleF03Patch(
  request: Request,
  id: string,
  deps?: F03HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const guard = await guardAndRateLimit(request, WRITE_ROLES, deps);
  if (!guard.ok) return guard.response;

  const trimmedId = id.trim();
  if (trimmedId.length === 0) {
    return jsonNoStore(
      { error: { code: "INVALID_ID", message: "Resource id is required." } },
      400,
    );
  }

  const parsedJson = await parseJsonBody(request);
  if (!parsedJson.ok) return parsedJson.response;

  const parsed = UpdateGmailSyncSchema.safeParse(parsedJson.body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Patch payload failed schema validation.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const input = parsed.data;
  const repo = getRepository(deps);
  const existing = await repo.findById(guard.principal.tenantId, trimmedId);
  if (!existing || existing.deletedAt !== null) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Gmail stage sync record not found." } },
      404,
    );
  }

  if (existing.version !== input.expectedVersion) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic concurrency conflict: expectedVersion does not match current version.",
          currentVersion: existing.version,
          expectedVersion: input.expectedVersion,
        },
      },
      409,
    );
  }

  const resilience = getResilience(deps);
  const degraded = input.simulateDegraded || resilience.isDegraded(guard.principal.tenantId);

  const prevResult = extractResultPayload(existing);
  const baseCrdt: CrdtState =
    prevResult?.crdt ?? createInitialCrdtState(input.nodeId, existing.lamportClock);

  const classification: ClassificationResult = input.message
    ? classifyGmailRecruitingStage(input.message, degraded)
    : prevResult?.classification ?? {
        stage: (RECRUITING_STAGES.includes(existing.stage as RecruitingStage)
          ? existing.stage
          : "UNCLASSIFIED") as RecruitingStage,
        confidence: 0.8,
        matchedSignals: [],
        stageScores: createZeroScoreMap(),
        atsVendorDetected: null,
        classifierMode: degraded ? "degraded_subject_heuristic" : "full_deterministic",
        degradedFallbackUsed: degraded,
      };

  const resolvedStage: RecruitingStage = input.manualStageOverride ?? classification.stage;
  const nextLamport = Math.max(
    baseCrdt.lamportClock + 1,
    input.lamportClock ?? baseCrdt.lamportClock + 1,
  );

  const stageDelta: CrdtDelta = {
    key: "stage",
    value: resolvedStage,
    lamport: nextLamport,
    nodeId: input.nodeId,
    tombstone: false,
  };

  const reconciled = reconcileLwwElementMap(
    baseCrdt,
    [stageDelta, ...input.deltas],
    input.vectorClock,
    nextLamport,
  );

  const finalCrdt = input.compactSnapshot
    ? compactCrdtSnapshot(reconciled.state)
    : reconciled.state;

  const mergedPayload = {
    ...(existing.payloadJson && typeof existing.payloadJson === "object"
      ? (existing.payloadJson as Record<string, unknown>)
      : {}),
    ...(input.applicationId !== undefined ? { applicationId: input.applicationId } : {}),
    ...(input.companyName !== undefined ? { companyName: input.companyName } : {}),
    ...(input.roleTitle !== undefined ? { roleTitle: input.roleTitle } : {}),
    ...(input.message !== undefined ? { message: input.message } : {}),
    ...(input.manualStageOverride !== undefined
      ? { manualStageOverride: input.manualStageOverride }
      : {}),
  };

  const payloadHash = computePayloadHash(mergedPayload);
  const status = degraded ? "DEGRADED_CLASSIFIED" : "CLASSIFIED";
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    guard.principal.tenantId,
    status,
    payloadHash,
    deps?.auditHmacKey,
  );

  const latencyMs = measureLatencyMs(startMs);
  const nextResult: GmailSyncResultPayload = {
    classification: {
      ...classification,
      stage: resolvedStage,
      degradedFallbackUsed: degraded,
    },
    crdt: finalCrdt,
    causalRelation: reconciled.causalRelation,
    manualOverrideApplied: input.manualStageOverride !== undefined,
    latencyMs,
  };

  const updated = await repo.updateWithVersion({
    tenantId: guard.principal.tenantId,
    id: trimmedId,
    expectedVersion: input.expectedVersion,
    status,
    stage: resolvedStage,
    lamportClock: finalCrdt.lamportClock,
    payloadHash,
    payloadJson: mergedPayload as Prisma.InputJsonValue,
    resultJson: nextResult as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Concurrent update detected while applying expectedVersion.",
          expectedVersion: input.expectedVersion,
        },
      },
      409,
    );
  }

  const usageLedger = getUsageLedger(deps);
  await usageLedger.recordUsage({
    tenantId: guard.principal.tenantId,
    featureCode: F03_FEATURE_CODE,
    resourceId: updated.id,
    actorId: guard.principal.actorId,
    unitsConsumed: 1,
  });

  const finalLatencyMs = measureLatencyMs(startMs);
  const event = buildSyncCloudEvent(updated, "updated", finalLatencyMs);
  return jsonNoStore(formatSyncResponse(updated, event, finalLatencyMs), 200);
}

export async function handleF03Delete(
  request: Request,
  id: string,
  deps?: F03HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const guard = await guardAndRateLimit(request, DELETE_ROLES, deps);
  if (!guard.ok) return guard.response;

  const trimmedId = id.trim();
  if (trimmedId.length === 0) {
    return jsonNoStore(
      { error: { code: "INVALID_ID", message: "Resource id is required." } },
      400,
    );
  }

  const repo = getRepository(deps);
  const existing = await repo.findById(guard.principal.tenantId, trimmedId);
  if (!existing || existing.deletedAt !== null) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Gmail stage sync record not found." } },
      404,
    );
  }

  const deleted = await repo.softDelete(guard.principal.tenantId, trimmedId);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Gmail stage sync record not found." } },
      404,
    );
  }

  const latencyMs = measureLatencyMs(startMs);
  const archivedRow: GmailSyncRow = {
    ...existing,
    status: "ARCHIVED",
    deletedAt: new Date(),
  };
  const event = buildSyncCloudEvent(archivedRow, "deleted", latencyMs);

  return jsonNoStore(
    {
      id: existing.id,
      tenantId: existing.tenantId,
      status: "ARCHIVED",
      deleted: true,
      usageRefunded: false,
      latencyMs,
      event,
    },
    200,
  );
}

export async function handleF03Stream(
  request: Request,
  id: string,
  deps?: F03HandlerDeps,
): Promise<Response> {
  const startMs = performance.now();
  const guard = await guardAndRateLimit(request, READ_ROLES, deps);
  if (!guard.ok) return guard.response;

  const trimmedId = id.trim();
  if (trimmedId.length === 0) {
    return jsonNoStore(
      { error: { code: "INVALID_ID", message: "Resource id is required." } },
      400,
    );
  }

  const repo = getRepository(deps);
  const row = await repo.findById(guard.principal.tenantId, trimmedId);
  if (!row || row.deletedAt !== null) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Gmail stage sync record not found." } },
      404,
    );
  }

  const latencyMs = measureLatencyMs(startMs);
  const resultPayload = extractResultPayload(row);

  const events: CloudEventEnvelope<unknown>[] = [
    buildSyncCloudEvent(row, "snapshot", latencyMs),
    buildCloudEvent(
      F03_CLOUDEVENT_TYPE,
      F03_CLOUDEVENT_SOURCE,
      `gmail-sync/${row.id}/crdt`,
      {
        id: row.id,
        tenantId: row.tenantId,
        stage: row.stage,
        lamportClock: row.lamportClock,
        version: row.version,
        auditChecksum: row.auditChecksum,
        crdtSnapshotHash: resultPayload?.crdt.snapshotHash ?? null,
        degradedFallbackUsed: row.degradedFallbackUsed,
        latencyMs,
      },
    ),
  ];

  return createSseResponse(events);
}
