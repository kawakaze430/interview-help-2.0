import "server-only";

import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";

import { hashApiKey } from "@/lib/auth/prod-guard";
import { lockForTransaction } from "@/lib/db-lock";
import { prisma } from "@/lib/prisma";
import { jsonNoStore } from "./batch01-kernel";

const label = z.string().trim().min(1).max(80);
const id = z.string().trim().min(1).max(128);
const commands = {
  POST: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("setup") }),
    z.strictObject({ action: z.literal("issue"), label, days: z.number().int().min(1).max(90) }),
  ]),
  PATCH: z.strictObject({ id, label }),
  DELETE: z.strictObject({ id }),
};
const select = { id: true, label: true, keyPrefix: true, expiresAt: true, createdAt: true };
const actorId = "session-owner";
const fail = (status: number, message: string) => jsonNoStore({ error: { message } }, status);

// Entry point is the session-only route. Never accept a tenant or actor in the body.
export async function workspace(request: Request, db = prisma) {
  if (request.headers.has("x-api-key") || request.headers.has("authorization") || request.headers.has("x-tenant-id")) {
    return fail(403, "Use the signed-in owner's session.");
  }
  const { method } = request;
  const data = method === "GET" ? null : await request.json().catch(() => null);
  if (method !== "GET" && method !== "POST" && method !== "PATCH" && method !== "DELETE") {
    return fail(405, "Unsupported workspace operation.");
  }
  const command = method === "GET" ? undefined : commands[method].safeParse(data);
  if (command && !command.success) return fail(400, "Invalid key, label or lifetime.");
  const input = command?.data;
  return db.$transaction(async tx => {
    await lockForTransaction(tx, 20612025);
    const members = await tx.prodTenantMembership.findMany({
      where: { actorId, status: "active" }, take: 2,
    });
    if (members.length === 0 && await tx.prodTenantMembership.count() === 0) {
      if (method === "GET") return jsonNoStore({ configured: false, keys: [] });
      if (!input || !("action" in input) || input.action !== "setup") return fail(409, "Create the workspace first.");
      const tenantId = randomUUID();
      await tx.prodTenantMembership.create({ data: { actorId, tenantId, roles: ["owner", "member"] } });
      return jsonNoStore({ configured: true, tenantId, keys: [] }, 201);
    }
    const member = members[0];
    if (members.length !== 1 || !Array.isArray(member.roles) || !member.roles.includes("owner")) {
      return fail(403, "An unambiguous active owner membership is required.");
    }
    const { tenantId } = member;
    const where = { actorId, tenantId, revokedAt: null };
    if (!input) {
      const keys = await tx.prodApiKey.findMany({ where, select, orderBy: { createdAt: "desc" } });
      return jsonNoStore({ configured: true, tenantId, keys });
    }
    if ("action" in input) {
      if (input.action === "setup") return fail(409, "The workspace is already configured.");
      if (!member.roles.includes("member")) return fail(403, "The issuer must hold the member role.");
      if (await tx.prodApiKey.count({ where }) >= 20) return fail(409, "Revoke an old key first (20 key limit).");
      const secret = "ih2_live_" + randomBytes(32).toString("base64url");
      const key = await tx.prodApiKey.create({
        data: { actorId, tenantId, label: input.label, keyPrefix: secret.slice(0, 16),
          lookupHash: hashApiKey(secret), expiresAt: new Date(Date.now() + input.days * 86_400_000),
          roles: ["member"] },
        select,
      });
      return jsonNoStore({ key, secret }, 201);
    }
    const changed = await tx.prodApiKey.updateMany({
      where: { ...where, id: input.id },
      data: method === "PATCH" ? { label: label.parse(data.label) } : { revokedAt: new Date() },
    });
    return changed.count === 1 ? jsonNoStore({ changed: true }) : fail(404, "Active key not found.");
  });
}
