import "server-only";

import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { authenticateAndAuthorize, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { buildCloudEvent, computeChainedAuditChecksum, computePayloadHash, createSseResponse, jsonNoStore, TenantResilienceController } from "./batch01-kernel";
import { type FeatureStateRepository, type ProdStateRow, type ProdUsageLedgerRepository, PrismaUsageLedgerRepository } from "./batch01-repositories";
import { studioContext } from "./context";

type PracticeDeps<Row extends ProdStateRow, Fields extends object> = {
  repo?: FeatureStateRepository<Row, Fields>;
  usageLedger?: ProdUsageLedgerRepository;
  resilience?: TenantResilienceController;
  authDeps?: ProdAuthDeps;
  hmacKey?: Uint8Array;
};
type Projection<F> = { result: object; fields: F; status: string; units: number };
type Scope = { tenantId: string; actorId: string };
type Input = { simulateDegraded?: boolean; targetTenantId?: string };
const invalid = (message: string) => jsonNoStore({ error: { code: "INVALID_INPUT", message } }, 400);
const missing = () => jsonNoStore({ error: { code: "NOT_FOUND", message: "Record unavailable." } }, 404);
const conflict = () => jsonNoStore({ error: { code: "CONFLICT", message: "This record changed. Reload before saving." } }, 409);
const version = z.number().int().positive();
const json = (value: object) => value as Prisma.InputJsonValue;

// The route wrapper owns the transaction, rate limit, replay receipt and change feed.
// Keep the domain projection identical on creation and on every revision.
export function practice<Row extends ProdStateRow, Fields extends object, Form extends Input>(spec: {
  feature: string;
  event: string;
  source: string;
  roles: readonly ProdRole[];
  schema: z.ZodType<Form>;
  states: readonly string[];
  repo: FeatureStateRepository<Row, Fields>;
  history: (scope: Scope, limit: number, before?: string) => Promise<Row[]>;
  project: (input: Form, degraded: boolean, previous?: Row) => Projection<Fields> | Promise<Projection<Fields>>;
}) {
  type Deps = PracticeDeps<Row, Fields>;
  const read = ["owner", "admin", "member", "viewer"] as const;
  const authorize = (request: Request, deps: Deps, edit = false) =>
    authenticateAndAuthorize(request, { requiredRoles: edit ? spec.roles : read, deps: deps.authDeps });
  const view = (row: Row) => {
    const { idempotencyKey, payloadHash, deletedAt, payloadJson, resultJson, ...data } = row;
    // Never return the stored replay key or request digest.
    void idempotencyKey;
    void payloadHash;
    void deletedAt;
    return { ...data, input: payloadJson, result: resultJson };
  };
  const event = (row: Row) => buildCloudEvent(spec.event, spec.source, row.id, view(row));
  const active = (row: Row | null, scope: Scope): row is Row =>
    !!row && !row.deletedAt && row.tenantId === scope.tenantId && row.actorId === scope.actorId;
  const owned = async (id: string, scope: Scope, deps: Deps) => {
    const row = await (deps.repo ?? spec.repo).findById(scope.tenantId, id);
    return active(row, scope) ? row : null;
  };

  async function list(req: Request, deps: Deps = {}) {
    const auth = await authorize(req, deps);
    if (!auth.ok) return auth.response;
    const { actorId, tenantId } = auth.principal;
    const params = new URL(req.url).searchParams;
    const limit = Number(params.get("limit") ?? 30);
    const before = params.get("before") ?? undefined;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (before !== undefined && !/^[\w-]{1,128}$/.test(before))) {
      return invalid("Invalid page size or cursor.");
    }
    const records = deps.repo
      ? (await deps.repo.list(tenantId, limit + 1)).filter(row => active(row, auth.principal))
      : await spec.history({ tenantId, actorId }, limit + 1, before);
    const items = records.slice(0, limit).map(view);
    const degraded = (deps.resilience ?? new TenantResilienceController()).isDegraded(tenantId);
    return jsonNoStore({ feature: spec.feature, items, count: items.length, degraded,
      next: records.length > limit ? items.at(-1)?.id : null });
  }

  async function save(req: Request, id: string | null, deps: Deps) {
    const start = performance.now();
    const auth = await authorize(req, deps, true);
    if (!auth.ok) return auth.response;
    const { tenantId, actorId } = auth.principal;
    const control = deps.resilience ?? new TenantResilienceController();
    if (!control.consumeRateLimit(tenantId)) return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Retry shortly." } }, 429);
    const raw = await req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("Expected a JSON object.");
    const repo = deps.repo ?? spec.repo;
    const current = id === null ? null : await owned(id, auth.principal, deps);
    if (id !== null && !current) return missing();
    const { status, expectedVersion, ...edits } = raw;
    if (current) {
      if (!version.safeParse(expectedVersion).success) return invalid("Supply a positive expectedVersion.");
      if (current.version !== expectedVersion) return conflict();
      if (status === undefined && !Object.keys(edits).length) return invalid("Supply changes.");
      if (status !== undefined && (!spec.states.includes(status) || Object.keys(edits).length)) return invalid("Invalid status transition.");
    } else if (status !== undefined || expectedVersion !== undefined) return invalid("Creation cannot set status or version.");
    const parsed = spec.schema.safeParse({ ...(current?.payloadJson as object), ...edits });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return invalid([issue.path.join("."), issue.message].filter(Boolean).join(" — "));
    }
    const input = parsed.data;
    if (input.targetTenantId && input.targetTenantId !== tenantId) return missing();
    if (input.simulateDegraded) return invalid("Unsupported control.");
    const hash = computePayloadHash(input);
    const key = (req.headers.get("idempotency-key") ?? req.headers.get("x-idempotency-key"))?.trim();
    if (!current) {
      if (!key || key.length > 200) return invalid("Supply an idempotency key.");
      const prior = await repo.findByIdempotencyKey(tenantId, key);
      if (prior) {
        if (!active(prior, auth.principal)) return missing();
        // After a PATCH only the enclosing transaction has the original request digest.
        if (prior.payloadHash !== hash && !(prior.version > 1 && studioContext.getStore())) return conflict();
        return jsonNoStore({ ...view(prior), idempotentReplay: true, event: event(prior) }, 200, { "x-idempotency-replayed": "true" });
      }
    }
    const degraded = control.isDegraded(tenantId);
    const projection = await spec.project(input, degraded, current ?? undefined);
    const state = status ?? projection.status;
    const auditChecksum = computeChainedAuditChecksum(current?.auditChecksum ?? "0".repeat(64), tenantId, state, hash, deps.hmacKey);
    const values = { ...projection.fields, tenantId, status: state, payloadHash: hash, auditChecksum,
      payloadJson: json(input), resultJson: json(projection.result), degradedFallbackUsed: degraded };
    const saved = current
      ? await repo.updateWithVersion({ ...values, id: current.id, expectedVersion: current.version })
      : await repo.create({ ...values, actorId, idempotencyKey: key! });
    if (!saved) return conflict();
    if (!current) {
      await (deps.usageLedger ?? new PrismaUsageLedgerRepository()).recordUsage({
        tenantId, actorId, featureCode: spec.feature, resourceId: saved.id, unitsConsumed: projection.units,
      });
    }
    return jsonNoStore({ ...view(saved), idempotentReplay: false, event: event(saved), latencyMs: performance.now() - start }, current ? 200 : 201);
  }

  async function access(req: Request, id: string, deps: Deps, action: "get" | "stream" | "archive") {
    const auth = await authorize(req, deps, action === "archive");
    if (!auth.ok) return auth.response;
    const current = await owned(id, auth.principal, deps);
    if (!current) return missing();
    if (action === "stream") return createSseResponse([event(current)]);
    if (action === "get") return jsonNoStore(view(current));
    const match = req.headers.get("if-match");
    if (match !== null && match !== String(current.version)) return conflict();
    if (!await (deps.repo ?? spec.repo).softDelete(auth.principal.tenantId, id)) return conflict();
    return jsonNoStore({ id, deleted: true, usageRefunded: false });
  }
  return {
    list,
    create: (req: Request, deps: Deps = {}) => save(req, null, deps),
    patch: (req: Request, id: string, deps: Deps = {}) => save(req, id, deps),
    get: (req: Request, id: string, deps: Deps = {}) => access(req, id, deps, "get"),
    stream: (req: Request, id: string, deps: Deps = {}) => access(req, id, deps, "stream"),
    archive: (req: Request, id: string, deps: Deps = {}) => access(req, id, deps, "archive"),
  };
}
