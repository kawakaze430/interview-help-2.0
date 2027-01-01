import "server-only";

import { checkWindow } from "./admission";
import { publishChange, studioFeed, type ChangeFeed } from "./notifications";
import { NextRequest } from "next/server";
import type { Prisma } from "@/generated/prisma/client";
import { authenticateAndAuthorize, type AuthenticatedPrincipal } from "@/lib/auth/prod-guard";
import { prisma } from "@/lib/prisma";
import { jsonNoStore, sha256Hex } from "./batch01-kernel";
import { studioContext, type StudioContext } from "./context";
import type { studioPath } from "./paths";

type Path = NonNullable<ReturnType<typeof studioPath>>;
type Scope = { tenantId: string; feature: string };
const roles = ["owner", "admin", "coach", "member", "viewer"] as const;
const error = (code: string, message: string, status: number) => jsonNoStore({ error: { code, message } }, status);
const conflict = () => error("IDEMPOTENCY_CONFLICT", "Request already processed with different data or identity.", 409);
class Rollback extends Error {
  constructor(readonly response: Response) { super("Uncommitted Studio response"); }
}

async function lock(tx: Prisma.TransactionClient, scope: Scope) {
  return tx.prodStudioScope.upsert({
    where: { tenantId_feature: scope }, create: scope, update: { revision: { increment: 1 } },
  });
}

// Admission commits separately so invalid requests and rolled back writes also cost a token.
async function admit(db: typeof prisma, scope: Scope) {
  return db.$transaction(async tx => {
    const state = await lock(tx, scope);
    const now = Math.max(Date.now(), state.refilledAt.getTime());
    const available = Math.min(60_000, state.milliTokens + 2 * (now - state.refilledAt.getTime()));
    if (available < 1000) return false;
    await tx.prodStudioScope.update({
      where: { tenantId_feature: scope },
      data: { milliTokens: available - 1000, refilledAt: new Date(now) },
    });
    return true;
  });
}

async function report(tx: Prisma.TransactionClient, scope: Scope, failed: boolean) {
  const row = await lock(tx, scope);
  const now = Date.now();
  const failures = failed && Array.isArray(row.failures)
    ? row.failures.filter((v): v is number => typeof v === "number" && now - v <= 30_000).slice(-4)
    : [];
  if (failed) failures.push(now);
  const blockedUntil = failures.length >= 5 ? new Date(now + 15_000) : null;
  await tx.prodStudioScope.update({ where: { tenantId_feature: scope }, data: { failures, blockedUntil } });
}

async function authorize(request: Request) {
  return authenticateAndAuthorize(request, { requiredRoles: roles });
}

async function readCommand(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if ((size += value.length) > 2_097_152) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function runStudioRequest(
  request: NextRequest, path: Path, invoke: (req: NextRequest) => Promise<Response>,
  db = prisma, verify = authorize, feed = studioFeed,
) {
  const auth = await verify(request);
  if (!auth.ok) return auth.response;
  const { tenantId, actorId } = auth.principal;
  const scope = { tenantId, feature: path.feature };
  const admission = await checkWindow(scope);
  if (admission === "unavailable") return error("LIMITER_UNAVAILABLE", "Cannot verify the request budget.", 503);
  if (admission === "limited" || (admission === "local-db" && !await admit(db, scope))) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Retry shortly." } }, 429, { "Retry-After": "1" });
  }
  const { method } = request;
  const create = method === "POST";
  const change = create || method === "PATCH" || method === "DELETE" || method === "PUT";
  const cursor = request.headers.get("last-event-id");
  if (path.stream && cursor !== null && (!/^\d{1,10}$/.test(cursor) || Number(cursor) > 2147483647)) {
    return error("INVALID_CURSOR", "Invalid stream cursor.", 400);
  }
  const primary = request.headers.get("idempotency-key");
  const alternate = request.headers.get("x-idempotency-key");
  const key = primary ?? alternate;
  if ((create && !key) || (primary !== null && alternate !== null && primary !== alternate) ||
      (key !== null && (!key.trim() || key.length > 200 || key.includes(",")))) {
    return error("INVALID_KEY", "Use one nonempty idempotency key of up to 200 characters.", 400);
  }
  const body = change ? await readCommand(request) : undefined;
  if (body === null) return error("PAYLOAD_TOO_LARGE", "Request exceeds 2 MiB.", 413);
  const requestHash = body ? sha256Hex(body.toString("base64")) : null;
  const keyHash = create && key ? sha256Hex(key) : null;

  // Next.js can proxy the route request. Undici cannot use that proxy as a
  // Request constructor input. Rebuild each write from its bounded byte copy
  // so a uniqueness retry also receives an independent, unconsumed body.
  const command = () => {
    if (!body) return request;
    const headers = new Headers(request.headers);
    if (keyHash) {
      headers.set("idempotency-key", keyHash);
      headers.set("x-idempotency-key", keyHash);
    }
    return new NextRequest(request.url, {
      method, headers, signal: request.signal, body: new Uint8Array(body),
    });
  };
  const run = async (input: NextRequest, replayOnly: boolean) =>
    db.$transaction(async tx => {
      const state = await lock(tx, scope);
      const receipt = keyHash && await tx.prodStudioChange.findUnique({
        where: { tenantId_feature_keyHash: { ...scope, keyHash } },
      });
      if (replayOnly && !receipt) throw new Rollback(conflict());
      if (receipt && (receipt.actorId !== actorId || receipt.requestHash !== requestHash)) throw new Rollback(conflict());
      const context: StudioContext = {
        tx, ...scope, actorId, operation: create ? "create" : method + ":" + state.revision,
        degraded: !!state.blockedUntil && state.blockedUntil.getTime() > Date.now(),
      };
      const response = await studioContext.run(context, () => invoke(input));
      if (!response.ok) throw new Rollback(response);
      if (receipt && context.meteredId) throw new Rollback(conflict());
      if (create && !receipt && !context.meteredId) throw new Error("Missing metered creation");
      if (change && !receipt) {
        const resourceId = create ? context.meteredId : path.resourceId;
        if (!resourceId || (context.meteredId && context.meteredId !== resourceId)) throw new Error("Invalid resource");
        await tx.prodStudioChange.create({ data: { ...scope, actorId, resourceId, action: method, keyHash, requestHash } });
        await publishChange(tx, { ...scope, resourceId });
      }
      if (context.failure !== undefined && !context.degraded) await report(tx, scope, context.failure);
      const latest = path.stream ? await tx.prodStudioChange.findFirst({
        where: { ...scope, resourceId: path.resourceId }, orderBy: { seq: "desc" },
      }) : null;
      if (path.stream && cursor !== null && Number(cursor) > (latest?.seq ?? 0)) {
        throw new Rollback(error("INVALID_CURSOR", "Cursor is beyond the latest change.", 400));
      }
      return { response, seq: cursor === null ? latest?.seq ?? 0 : Number(cursor) };
    }, { maxWait: 5000, timeout: 15000 });
  const uniqueViolation = (e: unknown) => e && typeof e === "object" && "code" in e && e.code === "P2002";
  try {
    const result = await run(command(), false).catch(err => {
      if (keyHash && uniqueViolation(err)) return run(command(), true);
      throw err;
    });
    if (path.stream && result.response.headers.get("content-type")?.includes("text/event-stream")) {
      return subscribe(request, path, auth.principal, result.response, result.seq, db, verify, feed);
    }
    return result.response;
  } catch (err) {
    if (err instanceof Rollback && err.response.status < 500) return err.response;
    if (uniqueViolation(err)) return conflict();
    await db.$transaction(tx => report(tx, scope, true));
    if (err instanceof Rollback) return err.response;
    throw err;
  }
}

// A bounded connection supports reconnect without holding a database transaction.
// Replay metadata only. The feature's own GET applies access checks to record contents.
async function subscribe(request: Request, path: Path, actor: AuthenticatedPrincipal,
  snapshot: Response, seq: number, db: typeof prisma, verify: typeof authorize, feed: ChangeFeed) {
  const resourceId = path.resourceId;
  if (!resourceId) return error("INVALID_STREAM", "Missing resource.", 400);
  const initial = await snapshot.text();
  const encoder = new TextEncoder();
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(45_000)]);
  const scope = { tenantId: actor.tenantId, feature: path.feature, resourceId };
  const subscription = await feed.open(scope, signal);
  let last = seq;
  let catchUp = true;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(initial.replace(/^id: .*$/gm, "id: " + seq)));
    },
    async pull(controller) {
      try {
        if ((!catchUp && !await subscription.wait()) || signal.aborted) {
          if (!stop.signal.aborted) controller.close();
          return;
        }
        const auth = await verify(request);
        if (!auth.ok || auth.principal.actorId !== actor.actorId || auth.principal.tenantId !== actor.tenantId ||
            actor.roles.some(role => !auth.principal.roles.includes(role))) {
          subscription.close();
          if (!stop.signal.aborted) controller.close();
          return;
        }
        const rows = await db.prodStudioChange.findMany({
          where: { ...scope, seq: { gt: last } },
          select: { seq: true, action: true, resourceId: true, createdAt: true }, orderBy: { seq: "asc" }, take: 50,
        });
        if (signal.aborted) {
          if (!stop.signal.aborted) controller.close();
          return;
        }
        catchUp = rows.length === 50;
        if (!rows.length) controller.enqueue(encoder.encode(": keep-alive\n\n"));
        for (const row of rows) {
          last = row.seq;
          controller.enqueue(encoder.encode("id: " + last + "\nevent: change\ndata: " + JSON.stringify(row) + "\n\n"));
          if (row.action === "DELETE") {
            subscription.close();
            return controller.close();
          }
        }
      } catch (cause) {
        subscription.close();
        throw cause;
      }
    },
    cancel() { stop.abort(); },
  }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "private, no-store", "X-Accel-Buffering": "no" } });
}
