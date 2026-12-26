import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestClient, resetDatabase } from "@/test/db";
import { studioPath } from "@/lib/prod/paths";
import { runStudioRequest } from "@/lib/prod/runtime";

type Dependencies = { hmacKey: Uint8Array; authDeps: import("@/lib/auth/prod-guard").ProdAuthDeps };

export function exercisePractice(paths: [string, string], initial: object, handlers: {
  create: (request: Request, deps: Dependencies) => Promise<Response>;
  list: (request: Request, deps: Dependencies) => Promise<Response>;
  get: (request: Request, id: string, deps: Dependencies) => Promise<Response>;
  patch: (request: Request, id: string, deps: Dependencies) => Promise<Response>;
  archive: (request: Request, id: string, deps: Dependencies) => Promise<Response>;
}) {
  const db = createTestClient();
  beforeAll(() => resetDatabase(db));
  afterAll(() => db.$disconnect());
  const principal = { actorId: "candidate", tenantId: "practice", roles: ["owner"], authMethod: "session" } as const;
  const verify = async () => ({ ok: true as const, principal });
  const issueKey = crypto.getRandomValues(new Uint8Array(32));
  const deps = {
    hmacKey: issueKey,
    authDeps: {
      getSessionFn: async () => ({ persistent: false, issuedAt: new Date(), expiresAt: new Date(Date.now() + 60000) }),
      findSessionMembership: async () => ({ ...principal, status: "active" as const }),
      getBearerSigningKey: () => issueKey,
      findApiKeyByHash: async () => null,
    },
  };
  function send(method: string, input?: object, id = "", alias = 0, match?: string) {
    const path = paths[alias] + (id ? "/" + id : "");
    const req = new NextRequest("https://app.test" + path, {
      method, body: JSON.stringify(input),
      headers: { "content-type": "application/json", ...(method === "POST" ? { "idempotency-key": "revision" } : {}),
        ...(match ? { "if-match": match } : {}) },
    });
    return runStudioRequest(req, studioPath(path)!, r => {
      if (method === "POST") return handlers.create(r, deps);
      if (method === "PATCH") return handlers.patch(r, id, deps);
      if (method === "DELETE") return handlers.archive(r, id, deps);
      return id ? handlers.get(r, id, deps) : handlers.list(r, deps);
    }, db, verify);
  }
  it("shares one transaction and revision history across both Studio aliases", async () => {
    expect((await send("POST", { ...initial, simulateDegraded: true })).status).toBe(400);
    const first = await send("POST", initial);
    expect(first.status).toBe(201);
    const row = await first.json();
    expect(row.version).toBe(1);
    expect(row.idempotencyKey).toBeUndefined();
    expect((await send("POST", initial, "", 1)).status).toBe(200);
    expect((await send("POST", {})).status).toBe(409);
    const page = await (await send("GET", undefined, "", 1)).json();
    expect(page.items.map((r: {id: string}) => r.id)).toEqual([row.id]);
    expect((await send("PATCH", { ...initial, expectedVersion: 1 }, row.id, 1)).status).toBe(200);
    expect((await send("PATCH", { ...initial, expectedVersion: 1 }, row.id)).status).toBe(409);
    expect((await (await send("GET", undefined, row.id)).json()).version).toBe(2);
    expect((await send("DELETE", undefined, row.id, 0, "1")).status).toBe(409);
    expect((await send("DELETE", undefined, row.id, 1, "2")).status).toBe(200);
    expect((await send("GET", undefined, row.id)).status).toBe(404);
    expect((await send("POST", initial)).status).toBe(404);
    expect(await db.prodUsageLedger.count()).toBe(1);
    expect(await db.prodStudioChange.count()).toBe(3);
  });
}
