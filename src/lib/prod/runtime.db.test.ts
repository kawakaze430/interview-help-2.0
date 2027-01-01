import { NextRequest, NextResponse } from "next/server";
import { afterAll, beforeEach, expect, it } from "vitest";
import { createTestClient, resetDatabase, testDatabaseUrl, testsUseSqlite } from "@/test/db";
import { authenticateAndAuthorize, hashApiKey } from "@/lib/auth/prod-guard";
import { PrismaResumeTailoringRepository, PrismaUsageLedgerRepository } from "./batch01-repositories";
import { createSseResponse, TenantResilienceController } from "./batch01-kernel";
import { studioContext } from "./context";
import { studioPath } from "./paths";
import { runStudioRequest } from "./runtime";
import { ChangeFeed, publishChange } from "./notifications";
import { workspace } from "./workspace";

const db = createTestClient();
beforeEach(() => resetDatabase(db));
afterAll(() => db.$disconnect());

const url = "https://app.test/api/v2/prod/resume-tailoring";
const path = studioPath(new URL(url).pathname)!;
const principal = { tenantId: "tenant", actorId: "actor", roles: ["member"], authMethod: "api_key" } as const;
const verify = async () => ({ ok: true as const, principal });
const scope = { tenantId: principal.tenantId, feature: path.feature };
const command = (method: string, body?: object, headers?: Record<string, string>) =>
  workspace(new Request("https://app.test/api/studio/keys", { method, body: JSON.stringify(body), headers }), db);

it("provisions once and issues, scopes, renames, revokes and removes access immediately", async () => {
  expect((await command("GET")).status).toBe(200);
  expect((await command("POST", { action: "issue", label: "bad", days: 91 })).status).toBe(400);
  expect((await command("POST", { action: "issue", label: "key", days: 1 })).status).toBe(409);
  expect((await command("POST", { action: "setup" }, { "x-api-key": "bad" })).status).toBe(403);
  const setup = await command("POST", { action: "setup" });
  const { tenantId } = await setup.json();
  expect(setup.status).toBe(201);
  expect((await command("POST", { action: "setup" })).status).toBe(409);
  const issued = await command("POST", { action: "issue", label: "first", days: 1 });
  const { key, secret } = await issued.json();
  expect(issued.headers.get("cache-control")).toContain("no-store");
  const check = () => db.$transaction(tx => studioContext.run({
    ...scope, tx, actorId: "session-owner", tenantId, degraded: false, operation: "read",
  }, () => authenticateAndAuthorize(new Request(url, { headers: { "x-api-key": secret } }), { requiredRoles: ["member"] })));
  expect((await check()).ok).toBe(true);
  const listing = await (await command("GET")).text();
  expect(listing).not.toContain(secret);
  expect(listing).not.toContain(hashApiKey(secret));
  expect((await command("PATCH", { id: key.id, label: "new" })).status).toBe(200);
  expect((await command("DELETE", { id: "unknown" })).status).toBe(404);
  await db.prodTenantMembership.updateMany({ data: { roles: ["owner"] } });
  expect((await check()).ok).toBe(false);
  await db.prodTenantMembership.updateMany({ data: { roles: ["owner", "member"] } });
  expect((await command("DELETE", { id: key.id })).status).toBe(200);
  expect((await check()).ok).toBe(false);
  expect((await command("DELETE", { id: key.id })).status).toBe(404);
  await db.prodTenantMembership.updateMany({ data: { status: "disabled" } });
  expect((await command("POST", { action: "setup" })).status).toBe(403);
});

const post = (body = "{}") => new NextRequest(url, {
  method: "POST", body, headers: { "idempotency-key": "same" },
});
const repo = new PrismaResumeTailoringRepository();
const ledger = new PrismaUsageLedgerRepository();
async function create(req: NextRequest) {
  const { actorId, tenantId } = principal;
  const idempotencyKey = req.headers.get("idempotency-key")!;
  const existing = await repo.findByIdempotencyKey(tenantId, idempotencyKey);
  if (existing) return Response.json(existing);
  const row = await repo.create({
    actorId, tenantId, idempotencyKey, payloadHash: "sha", payloadJson: {}, resultJson: {},
    status: "OK", auditChecksum: "checksum", degradedFallbackUsed: false,
  });
  await ledger.recordUsage({ actorId, tenantId, featureCode: scope.feature, resourceId: row.id, unitsConsumed: 3 });
  return Response.json(row, { status: 201 });
}

it("serializes competing writes, commits exactly one charge and rejects a changed retry", async () => {
  const send = () => runStudioRequest(post(), path, create, db, verify);
  const pair = await Promise.all([send(), send()]);
  expect(pair.map(x => x.status).sort()).toEqual([200, 201]);
  expect(await db.prodResumeTailoringRun.count()).toBe(1);
  expect(await db.prodUsageLedger.count()).toBe(1);
  expect(await db.prodStudioChange.count()).toBe(1);
  expect((await runStudioRequest(post('{"changed":true}'), path, create, db, verify)).status).toBe(409);
  const other = async () => ({ ok: true as const, principal: { ...principal, actorId: "different" } });
  expect((await runStudioRequest(post(), path, create, db, other)).status).toBe(409);
});

it("rolls back the entity, journal and charge on rejection or exception", async () => {
  const result = await runStudioRequest(post(), path, async req => {
    await create(req);
    return new Response(null, { status: 422 });
  }, db, verify);
  expect(result.status).toBe(422);
  await expect(runStudioRequest(post(), path, async req => {
    await create(req);
    throw Error("abort");
  }, db, verify)).rejects.toThrow("abort");
  expect(await db.prodResumeTailoringRun.count()).toBe(0);
  expect(await db.prodUsageLedger.count()).toBe(0);
  expect(await db.prodStudioChange.count()).toBe(0);
});

it("persists the breaker across controllers and rejects requests over the shared budget", async () => {
  for (let i = 0; i < 6; i++) {
    await runStudioRequest(new NextRequest(url), path, async () => {
      const control = new TenantResilienceController();
      expect(control.consumeRateLimit(scope.tenantId)).toBe(true);
      expect(() => control.consumeRateLimit("other")).toThrow("scope mismatch");
      expect(() => control.setDegraded(scope.tenantId, true)).toThrow("context required");
      expect(control.isDegraded(scope.tenantId)).toBe(i === 5);
      control.recordFailure(scope.tenantId);
      return Response.json({});
    }, db, verify);
  }
  await db.prodStudioScope.updateMany({ data: { milliTokens: 0, refilledAt: new Date(Date.now() + 10000) } });
  expect((await runStudioRequest(post(), path, create, db, verify)).status).toBe(429);
});

it("resumes the metadata stream and closes on deletion", async () => {
  const resourceId = "abc";
  await db.prodStudioChange.create({ data: { ...scope, resourceId, actorId: principal.actorId, action: "DELETE" } });
  const events = (cursor: string) => runStudioRequest(new NextRequest(url + "/abc/stream", {
    headers: { "Last-Event-ID": cursor },
  }), { ...path, resourceId, stream: true }, async () => createSseResponse([]), db, verify, new ChangeFeed(testDatabaseUrl()));
  expect((await events("-1")).status).toBe(400);
  const text = await (await events("0")).text();
  expect(text).toContain("DELETE");
  expect(text).not.toContain("actorId");
}, 10000);

it("rejects conflicting or empty idempotency keys before invoking the feature", async () => {
  const missing = new NextRequest(url, { method: "POST", body: "{}" });
  expect((await runStudioRequest(missing, path, create, db, verify)).status).toBe(400);
  for (const headers of [
    { "idempotency-key": "a", "x-idempotency-key": "b" },
    { "idempotency-key": "a,b", "x-idempotency-key": "a,b" },
    { "idempotency-key": "", "x-idempotency-key": "" },
  ]) {
    const request = new NextRequest(url, { method: "POST", headers, body: "{}" });
    expect((await runStudioRequest(request, path, create, db, verify)).status).toBe(400);
  }
  expect(await db.prodUsageLedger.count()).toBe(0);
  expect(await db.prodStudioChange.count()).toBe(0);
});

it("retains separate authorized update charges without charging a replayed create", async () => {
  const first = await runStudioRequest(post(), path, create, db, verify);
  const { id } = await first.json();
  for (const version of [1, 2]) {
    const req = new NextRequest(url + "/" + id, { method: "PATCH", body: JSON.stringify({ version }) });
    const response = await runStudioRequest(req, { ...path, resourceId: id }, async () => {
      const row = await dbRecord(version);
      if (!row) return new Response(null, { status: 409 });
      await ledger.recordUsage({ tenantId: scope.tenantId, featureCode: scope.feature, resourceId: id, actorId: principal.actorId, unitsConsumed: 1 });
      return Response.json(row);
    }, db, verify);
    expect(response.status).toBe(200);
  }
  async function dbRecord(expectedVersion: number) {
    return repo.updateWithVersion({
      tenantId: principal.tenantId, id, expectedVersion, status: "UPDATED",
      payloadHash: "changed", payloadJson: {}, resultJson: {}, auditChecksum: "next", degradedFallbackUsed: false,
    });
  }
  expect((await runStudioRequest(post(), path, create, db, verify)).status).toBe(200);
  expect(await db.prodUsageLedger.count()).toBe(3);
  expect(await db.prodStudioChange.count()).toBe(3);
});

it("delivers only committed wakeups and releases listeners on cancellation", async () => {
  const feed = new ChangeFeed(testDatabaseUrl());
  const topic = { ...scope, resourceId: "streamed" };
  const abort = new AbortController();
  const subscription = await feed.open(topic, abort.signal);
  const next = subscription.wait();
  try {
    if (testsUseSqlite()) {
      // SQLite reads the durable journal at heartbeat time without a listener.
      await db.$transaction(tx => publishChange(tx, topic));
      expect(await next).toBe(true);
    } else {
      const event = next.then(ready => ready ? "notified" : "closed");
      const quiet = () => new Promise<string>(resolve => setTimeout(() => resolve("quiet"), 100));
      await db.$transaction(tx => publishChange(tx, { ...topic, tenantId: "other" }));
      await expect(db.$transaction(async tx => {
        await publishChange(tx, topic);
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      expect(await Promise.race([event, quiet()])).toBe("quiet");
      await db.$transaction(tx => publishChange(tx, topic));
      expect(await Promise.race([event, new Promise(resolve => setTimeout(resolve, 1200))])).toBe("notified");
    }
    const pending = subscription.wait();
    abort.abort();
    expect(await pending).toBe(false);
    expect(await subscription.wait()).toBe(false);
  } finally {
    subscription.close();
  }
}, 10000);

it("stops a stream when the caller loses access before replay", async () => {
  let first = true;
  const check = async () => {
    if (first) {
      first = false;
      return verify();
    }
    return { ok: false as const, response: new NextResponse(null, { status: 403 }) };
  };
  const resourceId = "revoked";
  const response = await runStudioRequest(new NextRequest(url + "/revoked/stream"), { ...path, resourceId, stream: true },
    async () => createSseResponse([]), db, check, new ChangeFeed(testDatabaseUrl()));
  expect(await response.text()).toBe("");
}, 10000);

it("recovers a unique violation only for a matching committed receipt", async () => {
  const first = await runStudioRequest(post(), path, create, db, verify);
  const { id } = await first.json();
  let calls = 0;
  const replay = await runStudioRequest(post(), path, async request => {
    expect(await request.text()).toBe("{}");
    if (++calls === 1) {
      // A real unique index failure invalidates this transaction on PostgreSQL.
      await dbCollision();
    }
    return create(request);
  }, db, verify);
  async function dbCollision() {
    await ledger.recordUsage({ tenantId: scope.tenantId, featureCode: scope.feature, resourceId: id,
      actorId: principal.actorId, unitsConsumed: 3 });
  }
  expect(replay.status).toBe(200);
  expect(calls).toBe(2);
  const other = new NextRequest(url, { method: "POST", body: "{}", headers: { "idempotency-key": "unrelated" } });
  const unrelated = await runStudioRequest(other, path, async () => {
    await dbCollision();
    return Response.json({});
  }, db, verify);
  expect(unrelated.status).toBe(409);
  expect(await db.prodStudioChange.count()).toBe(1);
  expect(await db.prodUsageLedger.count()).toBe(1);
});

it("forwards a proxied App Router request without passing its receiver to Undici", async () => {
  const input = JSON.stringify({ story: "Résumé · अनुभव" });
  const proxied = new Proxy(post(input), {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const result = await runStudioRequest(proxied, path, async req => {
    expect(req.url).toBe(url);
    expect(req.method).toBe("POST");
    expect(req.headers.get("idempotency-key")).toMatch(/^[a-f0-9]{64}$/);
    expect(await req.text()).toBe(input);
    return create(req);
  }, db, verify);
  expect(result.status).toBe(201);
  expect(await db.prodUsageLedger.count()).toBe(1);
});

it("rejects a future cursor and drains multiple pages of committed changes in order", async () => {
  const resourceId = "paginated";
  const records = await db.$transaction(Array.from({ length: 53 }, (_, i) =>
    db.prodStudioChange.create({ data: { ...scope, resourceId, actorId: principal.actorId, action: i === 52 ? "DELETE" : "PATCH" } })));
  const open = (cursor: number) => runStudioRequest(new NextRequest(url + "/paginated/stream", {
    headers: { "Last-Event-ID": String(cursor) },
  }), { ...path, resourceId, stream: true }, async () => createSseResponse([]), db, verify, new ChangeFeed(testDatabaseUrl()));
  expect((await open(records[52].seq + 1)).status).toBe(400);
  const body = await (await open(records[0].seq)).text();
  expect(Array.from(body.matchAll(/^id: (\d+)$/gm), m => Number(m[1]))).toEqual(records.slice(1).map(r => r.seq));
}, 15000);
