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
  PrismaThankYouFollowUpDraftRepository,
  type ThankYouFollowUpDraftRow,
} from "@/lib/prod/batch13-repositories";

export const F62_FEATURE_CODE = "R06-F62";
export const F62_EVENT_TYPE = "com.vitatalent.r06.contextual_thank_you_follow_up_drafter.v1";
export const F62_EVENT_SOURCE = "/api/v2/prod/thank-you-drafter";
const F62_GENESIS_CHECKSUM = "0".repeat(64);
export const F62_DRAFT_SLA_MS = 3000;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const GENERIC_CLICHES: readonly string[] = [
  "thank you for your time",
  "look forward to hearing from you",
  "looking forward to hearing from you",
  "great speaking with you",
  "pleasure speaking with you",
  "passionate self-starter",
  "hit the ground running",
  "team player",
  "exciting opportunity",
  "synergy",
  "think outside the box",
  "wear many hats",
  "best regards",
  "don't hesitate to reach out",
  "do not hesitate to reach out",
];

export const CreateThankYouDraftSchema = z.object({
  interviewerName: z.string().trim().min(2).max(120),
  companyName: z.string().trim().min(2).max(120),
  roleTitle: z.string().trim().min(2).max(160),
  topicsDiscussed: z.array(z.string().trim().min(2).max(240)).min(1).max(8),
  followUpProofPoint: z.string().trim().min(5).max(400),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchThankYouDraftSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["DRAFTED", "REVIEWED", "SENT", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateThankYouDraftInput = z.infer<typeof CreateThankYouDraftSchema>;

export interface ThankYouDraftResult {
  readonly interviewerName: string;
  readonly companyName: string;
  readonly roleTitle: string;
  readonly subject: string;
  readonly emailLines: readonly [string, string, string];
  readonly emailBody: string;
  readonly lineCount: number;
  readonly clicheCount: number;
  readonly strippedInputCliches: readonly string[];
  readonly draftDurationMs: number;
  readonly draftSlaMs: number;
  readonly draftWithinSla: boolean;
  readonly draftDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F62HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ThankYouFollowUpDraftRow,
    { readonly clicheCount: number; readonly lineCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeSentence(text: string, fallback: string): string {
  const cleaned = text.replace(/\s+/g, " ").replace(/^[,;:\s]+|[,;:\s.]+$/g, "").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export function detectCliches(text: string): string[] {
  const lower = text.toLowerCase();
  return GENERIC_CLICHES.filter((phrase) => lower.includes(phrase));
}

export function stripCliches(text: string): {
  readonly cleaned: string;
  readonly matched: readonly string[];
} {
  const matched: string[] = [];
  let current = text;
  for (const phrase of GENERIC_CLICHES) {
    const pattern = new RegExp(escapeRegex(phrase), "gi");
    if (pattern.test(current)) {
      matched.push(phrase);
      current = current.replace(pattern, " ");
    }
  }
  return {
    cleaned: current.replace(/\s+/g, " ").trim(),
    matched,
  };
}

export function buildThankYouDraft(
  input: CreateThankYouDraftInput,
  degraded: boolean,
  elapsedMs: number,
): ThankYouDraftResult {
  const strippedInputCliches = new Set<string>();

  const cleanedTopics = input.topicsDiscussed.map((topic) => {
    const { cleaned, matched } = stripCliches(topic);
    for (const phrase of matched) strippedInputCliches.add(phrase);
    return normalizeSentence(cleaned, "our roadmap discussion");
  });

  const proofStrip = stripCliches(input.followUpProofPoint);
  for (const phrase of proofStrip.matched) strippedInputCliches.add(phrase);
  const cleanProof = normalizeSentence(
    proofStrip.cleaned,
    "the implementation notes we reviewed during the interview",
  );

  const primaryTopic = cleanedTopics[0] ?? "our roadmap discussion";
  const secondaryTopic = cleanedTopics[1];
  const interviewer = normalizeSentence(input.interviewerName, "Hiring Lead");
  const company = normalizeSentence(input.companyName, "the team");
  const role = normalizeSentence(input.roleTitle, "the role");

  const line1 = `${interviewer}, our conversation on ${primaryTopic} clarified the core challenge for the ${role} seat at ${company}.`;
  const line2 =
    !degraded && secondaryTopic
      ? `Directly related to ${secondaryTopic}: ${cleanProof}.`
      : `Here is the concrete reference I promised: ${cleanProof}.`;
  const line3 = `If useful ahead of the ${company} debrief, I can share a concise one-page rollout outline this week.`;

  const sanitizedLine1 = normalizeSentence(stripCliches(line1).cleaned, `${interviewer}, thanks for discussing ${primaryTopic}.`);
  const sanitizedLine2 = normalizeSentence(stripCliches(line2).cleaned, `Key reference: ${cleanProof}.`);
  const sanitizedLine3 = normalizeSentence(
    stripCliches(line3).cleaned,
    `I can send a concise rollout outline for ${company} whenever helpful.`,
  );

  const emailLines: readonly [string, string, string] = [
    `${sanitizedLine1}.`,
    `${sanitizedLine2}.`,
    `${sanitizedLine3}.`,
  ];
  const emailBody = emailLines.join("\n");
  const remainingCliches = detectCliches(emailBody);

  const subject = `${role} follow-up: ${primaryTopic}`;
  const draftDurationMs = Number(Math.max(0, elapsedMs).toFixed(2));
  const draftDigestSha256 = sha256Hex(`${subject}|${emailBody}`);

  return {
    interviewerName: interviewer,
    companyName: company,
    roleTitle: role,
    subject,
    emailLines,
    emailBody,
    lineCount: emailLines.length,
    clicheCount: remainingCliches.length,
    strippedInputCliches: [...strippedInputCliches],
    draftDurationMs,
    draftSlaMs: F62_DRAFT_SLA_MS,
    draftWithinSla: draftDurationMs < F62_DRAFT_SLA_MS,
    draftDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F62HandlerDeps) {
  return deps?.repo ?? new PrismaThankYouFollowUpDraftRepository();
}

function getLedger(deps?: F62HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F62HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ThankYouFollowUpDraftRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    clicheCount: row.clicheCount,
    lineCount: row.lineCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF62List(
  request: Request,
  deps?: F62HandlerDeps,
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

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F62_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F62_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF62Create(
  request: Request,
  deps?: F62HandlerDeps,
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
      {
        error: {
          code: "RATE_LIMITED",
          message: "Tenant rate limit exceeded for thank-you drafter",
        },
      },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = CreateThankYouDraftSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid thank-you follow-up draft payload",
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
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted thank-you follow-up draft cannot be resurrected",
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
            message: "Idempotency key already used with a different payload",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(F62_EVENT_TYPE, F62_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = buildThankYouDraft(parsed.data, degraded, performance.now() - startMs);
  const status = degraded ? "DEGRADED_FALLBACK" : "DRAFTED";
  const auditChecksum = computeChainedAuditChecksum(
    F62_GENESIS_CHECKSUM,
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
    clicheCount: result.clicheCount,
    lineCount: result.lineCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F62_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F62_EVENT_TYPE, F62_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF62Get(
  request: Request,
  id: string,
  deps?: F62HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Thank-you follow-up draft not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF62Patch(
  request: Request,
  id: string,
  deps?: F62HandlerDeps,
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
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = PatchThankYouDraftSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid thank-you follow-up draft patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Thank-you follow-up draft not found" } },
      404,
    );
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
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(F62_EVENT_TYPE, F62_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF62Delete(
  request: Request,
  id: string,
  deps?: F62HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Thank-you follow-up draft not found" } },
      404,
    );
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

export async function handleF62Stream(
  request: Request,
  id: string,
  deps?: F62HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Thank-you follow-up draft not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F62_EVENT_TYPE, F62_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}
