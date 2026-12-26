import "server-only";

import { createHash, randomUUID } from "node:crypto";

// One Redis command, with the provider's clock shared across application replicas.
// Only an opaque bucket ID and a random request ID leave the application.
const slidingWindow = `
local now = redis.call('TIME')
local ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ms - 30000)
if redis.call('ZCARD', KEYS[1]) >= 60 then return 0 end
redis.call('ZADD', KEYS[1], ms, ARGV[1])
redis.call('PEXPIRE', KEYS[1], 30000)
return 1`;

type Provider = { url?: string; token?: string };
type Decision = "local-db" | "admitted" | "limited" | "unavailable";

export async function checkWindow(
  scope: { tenantId: string; feature: string },
  config: Provider = { url: process.env.STUDIO_REDIS_REST_URL, token: process.env.STUDIO_REDIS_REST_TOKEN },
  send: typeof fetch = fetch,
): Promise<Decision> {
  const { url, token } = config;
  if (url === undefined && token === undefined) return "local-db";
  if (!url || !token?.trim()) return "unavailable";
  try {
    const endpoint = new URL(url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return "unavailable";
    const bucket = createHash("sha256").update(JSON.stringify([scope.tenantId, scope.feature])).digest("hex");
    const response = await send(endpoint, {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(1500),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(["EVAL", slidingWindow, "1", "studio:" + bucket, randomUUID()]),
    });
    if (!response.ok) return "unavailable";
    const reply: unknown = await response.json();
    if (!reply || typeof reply !== "object" || "error" in reply || !("result" in reply)) return "unavailable";
    return reply.result === 1 ? "admitted" : reply.result === 0 ? "limited" : "unavailable";
  } catch {
    return "unavailable";
  }
}
