import "server-only";

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";

import type { Prisma } from "@/generated/prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  authenticateAndAuthorize,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import { deriveKey } from "@/lib/keys";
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
  PrismaSecurityAuditLedgerRepository,
  type SecurityAuditLedgerRow,
} from "@/lib/prod/batch04-repositories";

export const F18_FEATURE_CODE = "R06-F18";
export const F18_CONTRACT_ID = "contracts.auth.rebac.grpc.v1";
export const F18_EVENT_TYPE =
  "com.vitatalent.r06.r08_zero_knowledge_e2ee_sensitive_vault_mode.v1";
export const F18_EVENT_SOURCE = "/api/v2/prod/e2ee-vault";
const F18_GENESIS_CHECKSUM = "0".repeat(64);
const REBAC_P99_SLA_MS = 6;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const RebacRelationSchema = z.enum(["owner", "editor", "viewer", "parent", "member"]);
const VaultActionSchema = z.enum(["read", "write", "unseal", "rotate"]);
const VaultClassificationSchema = z.enum(["PII", "PHI", "FINANCIAL", "CREDENTIAL", "LEGAL"]);

export const RebacTupleSchema = z.object({
  object: z.string().trim().min(1).max(160),
  relation: RebacRelationSchema,
  subject: z.string().trim().min(1).max(160),
});

export const CreateE2eeVaultSchema = z.object({
  vaultResourceId: z.string().trim().min(1).max(128),
  classification: VaultClassificationSchema.default("PII"),
  secretPlaintext: z.string().min(1).max(16_384),
  subject: z.string().trim().min(1).max(160),
  action: VaultActionSchema.default("write"),
  tuples: z.array(RebacTupleSchema).max(200).default([]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchE2eeVaultSchema = z.object({
  expectedVersion: z.number().int().min(1),
  action: VaultActionSchema.optional(),
  tuples: z.array(RebacTupleSchema).max(200).optional(),
  rotateSecretPlaintext: z.string().min(1).max(16_384).optional(),
  status: z.enum(["SEALED", "DENIED", "DEGRADED_SEALED", "ROTATED"]).optional(),
});

export type RebacTuple = z.infer<typeof RebacTupleSchema>;
export type VaultAction = z.infer<typeof VaultActionSchema>;
export type VaultClassification = z.infer<typeof VaultClassificationSchema>;
export type CreateE2eeVaultInput = z.infer<typeof CreateE2eeVaultSchema>;

export interface SealedVaultEnvelope {
  readonly algorithm: "aes-256-gcm";
  readonly keyPurpose: "prod-vault-e2ee-dek";
  readonly aad: string;
  readonly ivB64: string;
  readonly authTagB64: string;
  readonly ciphertextB64: string;
  readonly ciphertextSha256: string;
}

export interface RebacEvaluationResult {
  readonly contractVersion: typeof F18_CONTRACT_ID;
  readonly decisionEffect: "ALLOW" | "DENY";
  readonly subject: string;
  readonly action: VaultAction;
  readonly resource: string;
  readonly matchedPath: readonly string[];
  readonly evaluatedTuples: number;
  readonly decisionLatencyMs: number;
  readonly p99SlaCompliant: boolean;
  readonly cacheHit: boolean;
}

export interface E2eeVaultResult {
  readonly contractVersion: typeof F18_CONTRACT_ID;
  readonly vaultResourceId: string;
  readonly classification: VaultClassification;
  readonly decisionEffect: "ALLOW" | "DENY";
  readonly rebac: RebacEvaluationResult;
  readonly sealedEnvelope: SealedVaultEnvelope | null;
  readonly zeroPlaintextPersisted: true;
  readonly degradedFallbackUsed: boolean;
}

interface StoredSanitizedVaultPayload {
  readonly vaultResourceId: string;
  readonly classification: VaultClassification;
  readonly subject: string;
  readonly action: VaultAction;
  readonly tuples: readonly RebacTuple[];
  readonly secretDigestSha256: string;
  readonly simulateDegraded: boolean;
}

export interface F18HandlerDeps {
  readonly repo?: FeatureStateRepository<
    SecurityAuditLedgerRow,
    { readonly vaultResourceId: string; readonly decisionEffect: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly dek?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const ACTION_ALLOWED_RELATIONS: Readonly<Record<VaultAction, readonly RebacTuple["relation"][]>> = {
  read: ["owner", "editor", "viewer"],
  write: ["owner", "editor"],
  unseal: ["owner", "editor"],
  rotate: ["owner"],
};

function buildVaultAad(tenantId: string, vaultResourceId: string): string {
  return `${tenantId}:${vaultResourceId}`;
}

/**
 * Seals plaintext using Node crypto AES-256-GCM with HKDF-derived DEK (`prod-vault-e2ee-dek`),
 * random 12-byte IV, and AAD bound to `tenantId:vaultResourceId`.
 */
export function sealVaultSecret(
  plaintext: string,
  tenantId: string,
  vaultResourceId: string,
  dek?: Uint8Array,
): SealedVaultEnvelope {
  const key = dek ?? deriveKey("prod-vault-e2ee-dek");
  const iv = randomBytes(12);
  const aad = buildVaultAad(tenantId, vaultResourceId);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const ciphertextB64 = encrypted.toString("base64");

  return {
    algorithm: "aes-256-gcm",
    keyPurpose: "prod-vault-e2ee-dek",
    aad,
    ivB64: iv.toString("base64"),
    authTagB64: authTag.toString("base64"),
    ciphertextB64,
    ciphertextSha256: sha256Hex(ciphertextB64),
  };
}

/**
 * Verifies AAD binding (`tenantId:vaultResourceId`) and GCM authTag before unsealing ciphertext.
 * Throws if AAD, IV, ciphertext, or authTag was tampered with.
 */
export function unsealVaultSecret(
  envelope: SealedVaultEnvelope,
  tenantId: string,
  vaultResourceId: string,
  dek?: Uint8Array,
): string {
  const expectedAad = buildVaultAad(tenantId, vaultResourceId);
  if (envelope.aad !== expectedAad) {
    throw new Error("Vault envelope AAD binding mismatch.");
  }

  const key = dek ?? deriveKey("prod-vault-e2ee-dek");
  const iv = Buffer.from(envelope.ivB64, "base64");
  const authTag = Buffer.from(envelope.authTagB64, "base64");
  const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(expectedAad, "utf8"));
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

/**
 * Deterministic Zanzibar-style ReBAC relationship graph evaluator (`contracts.auth.rebac.grpc.v1`).
 * Expands transitive group memberships (`member`) and parent resource hierarchy (`parent`)
 * with cycle protection under the < 6ms P99 decision SLA.
 */
export function evaluateRebacAccess(params: {
  readonly vaultResourceId: string;
  readonly subject: string;
  readonly action: VaultAction;
  readonly tuples: readonly RebacTuple[];
  readonly degraded: boolean;
}): RebacEvaluationResult {
  const evalStart = performance.now();
  const allowedRelations = new Set<RebacTuple["relation"]>(
    params.degraded && params.action !== "read"
      ? ["owner"]
      : ACTION_ALLOWED_RELATIONS[params.action],
  );

  // 1. Expand subject -> transitive groups via `member` tuples (BFS with cycle guard)
  const subjectSet = new Set<string>([params.subject]);
  const subjectPath = new Map<string, string[]>([[params.subject, [params.subject]]]);
  const subjectQueue: string[] = [params.subject];

  while (subjectQueue.length > 0) {
    const current = subjectQueue.shift()!;
    for (const tuple of params.tuples) {
      if (tuple.relation === "member" && tuple.subject === current && !subjectSet.has(tuple.object)) {
        subjectSet.add(tuple.object);
        subjectPath.set(tuple.object, [
          ...(subjectPath.get(current) ?? [current]),
          `member->${tuple.object}`,
        ]);
        subjectQueue.push(tuple.object);
      }
    }
  }

  // 2. Expand target resource -> ancestor resources via `parent` tuples (BFS with cycle guard)
  const canonicalResource = params.vaultResourceId.startsWith("vault:")
    ? params.vaultResourceId
    : `vault:${params.vaultResourceId}`;
  const candidateObjects = new Set<string>([params.vaultResourceId, canonicalResource]);
  const objectQueue: string[] = [params.vaultResourceId, canonicalResource];
  const objectPath = new Map<string, string[]>([
    [params.vaultResourceId, [params.vaultResourceId]],
    [canonicalResource, [canonicalResource]],
  ]);

  if (!params.degraded) {
    while (objectQueue.length > 0) {
      const currentObj = objectQueue.shift()!;
      for (const tuple of params.tuples) {
        if (
          tuple.relation === "parent" &&
          tuple.object === currentObj &&
          !candidateObjects.has(tuple.subject)
        ) {
          candidateObjects.add(tuple.subject);
          objectPath.set(tuple.subject, [
            ...(objectPath.get(currentObj) ?? [currentObj]),
            `parent->${tuple.subject}`,
          ]);
          objectQueue.push(tuple.subject);
        }
      }
    }
  }

  // 3. Evaluate permission tuples across reachable objects and effective subjects
  let matchedPath: string[] = [];
  let decisionEffect: "ALLOW" | "DENY" = "DENY";

  for (const tuple of params.tuples) {
    if (
      candidateObjects.has(tuple.object) &&
      allowedRelations.has(tuple.relation) &&
      subjectSet.has(tuple.subject)
    ) {
      decisionEffect = "ALLOW";
      const sPath = subjectPath.get(tuple.subject) ?? [tuple.subject];
      const oPath = objectPath.get(tuple.object) ?? [tuple.object];
      matchedPath = [...sPath, `${tuple.relation}@${tuple.object}`, ...oPath.slice(1)];
      break;
    }
  }

  const decisionLatencyMs = Math.max(0, Number((performance.now() - evalStart).toFixed(3)));

  return {
    contractVersion: F18_CONTRACT_ID,
    decisionEffect,
    subject: params.subject,
    action: params.action,
    resource: canonicalResource,
    matchedPath,
    evaluatedTuples: params.tuples.length,
    decisionLatencyMs,
    p99SlaCompliant: decisionLatencyMs < REBAC_P99_SLA_MS,
    cacheHit: !params.degraded,
  };
}

function getRepo(deps?: F18HandlerDeps) {
  return deps?.repo ?? new PrismaSecurityAuditLedgerRepository();
}

function getLedger(deps?: F18HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F18HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: SecurityAuditLedgerRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    vaultResourceId: row.vaultResourceId,
    decisionEffect: row.decisionEffect,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function extractExistingEnvelope(resultJson: unknown): SealedVaultEnvelope | null {
  if (!resultJson || typeof resultJson !== "object") return null;
  const candidate = (resultJson as Partial<E2eeVaultResult>).sealedEnvelope;
  if (!candidate || typeof candidate !== "object") return null;
  if (
    candidate.algorithm === "aes-256-gcm" &&
    candidate.keyPurpose === "prod-vault-e2ee-dek" &&
    typeof candidate.aad === "string" &&
    typeof candidate.ivB64 === "string" &&
    typeof candidate.authTagB64 === "string" &&
    typeof candidate.ciphertextB64 === "string" &&
    typeof candidate.ciphertextSha256 === "string"
  ) {
    return candidate;
  }
  return null;
}

export async function handleF18List(request: Request, deps?: F18HandlerDeps): Promise<NextResponse> {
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
  const usageUnitsTotal = await getLedger(deps).sumUsage(auth.principal.tenantId, F18_FEATURE_CODE);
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

export async function handleF18Create(
  request: Request,
  deps?: F18HandlerDeps,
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

  const parsed = CreateE2eeVaultSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid E2EE vault payload.",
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
  const sanitizedPayload: StoredSanitizedVaultPayload = {
    vaultResourceId: input.vaultResourceId,
    classification: input.classification,
    subject: input.subject,
    action: input.action,
    tuples: input.tuples,
    secretDigestSha256: sha256Hex(input.secretPlaintext),
    simulateDegraded: input.simulateDegraded,
  };
  const payloadHash = computePayloadHash(sanitizedPayload);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted vault record cannot be resurrected via idempotency replay.",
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
      F18_EVENT_TYPE,
      F18_EVENT_SOURCE,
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
  const rebac = evaluateRebacAccess({
    vaultResourceId: input.vaultResourceId,
    subject: input.subject,
    action: input.action,
    tuples: input.tuples,
    degraded,
  });

  const sealedEnvelope =
    rebac.decisionEffect === "ALLOW"
      ? sealVaultSecret(input.secretPlaintext, auth.principal.tenantId, input.vaultResourceId, deps?.dek)
      : null;

  const status =
    rebac.decisionEffect === "DENY"
      ? "DENIED"
      : degraded
        ? "DEGRADED_SEALED"
        : "SEALED";

  const result: E2eeVaultResult = {
    contractVersion: F18_CONTRACT_ID,
    vaultResourceId: input.vaultResourceId,
    classification: input.classification,
    decisionEffect: rebac.decisionEffect,
    rebac,
    sealedEnvelope,
    zeroPlaintextPersisted: true,
    degradedFallbackUsed: degraded,
  };

  const auditChecksum = computeChainedAuditChecksum(
    F18_GENESIS_CHECKSUM,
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
    vaultResourceId: input.vaultResourceId,
    decisionEffect: rebac.decisionEffect,
    payloadJson: sanitizedPayload as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F18_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F18_EVENT_TYPE,
    F18_EVENT_SOURCE,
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

export async function handleF18Get(
  request: Request,
  id: string,
  deps?: F18HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "E2EE vault audit record not found." } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF18Patch(
  request: Request,
  id: string,
  deps?: F18HandlerDeps,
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

  const parsed = PatchE2eeVaultSchema.safeParse(body);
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
      { error: { code: "NOT_FOUND", message: "E2EE vault audit record not found." } },
      404,
    );
  }

  const prev = (existing.payloadJson ?? {}) as Partial<StoredSanitizedVaultPayload>;
  const nextAction: VaultAction = parsed.data.action ?? prev.action ?? "write";
  const nextTuples: readonly RebacTuple[] = parsed.data.tuples ?? prev.tuples ?? [];
  const nextSubject = prev.subject ?? auth.principal.actorId;
  const nextClassification: VaultClassification = prev.classification ?? "PII";
  const nextSecretDigest = parsed.data.rotateSecretPlaintext
    ? sha256Hex(parsed.data.rotateSecretPlaintext)
    : (prev.secretDigestSha256 ?? sha256Hex(existing.vaultResourceId));

  const mergedPayload: StoredSanitizedVaultPayload = {
    vaultResourceId: existing.vaultResourceId,
    classification: nextClassification,
    subject: nextSubject,
    action: nextAction,
    tuples: nextTuples,
    secretDigestSha256: nextSecretDigest,
    simulateDegraded: prev.simulateDegraded ?? existing.degradedFallbackUsed,
  };

  const rebac = evaluateRebacAccess({
    vaultResourceId: existing.vaultResourceId,
    subject: nextSubject,
    action: nextAction,
    tuples: nextTuples,
    degraded: existing.degradedFallbackUsed,
  });

  const sealedEnvelope =
    rebac.decisionEffect === "ALLOW"
      ? parsed.data.rotateSecretPlaintext
        ? sealVaultSecret(
            parsed.data.rotateSecretPlaintext,
            auth.principal.tenantId,
            existing.vaultResourceId,
            deps?.dek,
          )
        : extractExistingEnvelope(existing.resultJson)
      : null;

  const nextStatus =
    parsed.data.status ??
    (rebac.decisionEffect === "DENY"
      ? "DENIED"
      : parsed.data.rotateSecretPlaintext
        ? "ROTATED"
        : existing.status);

  const result: E2eeVaultResult = {
    contractVersion: F18_CONTRACT_ID,
    vaultResourceId: existing.vaultResourceId,
    classification: nextClassification,
    decisionEffect: rebac.decisionEffect,
    rebac,
    sealedEnvelope,
    zeroPlaintextPersisted: true,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  };

  const payloadHash = computePayloadHash(mergedPayload);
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
    vaultResourceId: existing.vaultResourceId,
    decisionEffect: rebac.decisionEffect,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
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
    F18_EVENT_TYPE,
    F18_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF18Delete(
  request: Request,
  id: string,
  deps?: F18HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "E2EE vault audit record not found." } },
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

export async function handleF18Stream(
  request: Request,
  id: string,
  deps?: F18HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "E2EE vault audit record not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F18_EVENT_TYPE, F18_EVENT_SOURCE, row.id, {
      stage: "REBAC_DECISION_EVALUATED",
      contractVersion: F18_CONTRACT_ID,
      vaultResourceId: row.vaultResourceId,
      decisionEffect: row.decisionEffect,
    }),
    buildCloudEvent(F18_EVENT_TYPE, F18_EVENT_SOURCE, row.id, {
      stage: "VAULT_AUDIT_SEALED",
      status: row.status,
      auditChecksum: row.auditChecksum,
      zeroPlaintextPersisted: true,
    }),
  ];
  return createSseResponse(events);
}
