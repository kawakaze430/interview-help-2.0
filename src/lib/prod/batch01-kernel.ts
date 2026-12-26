import "server-only";

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { studioContext } from "./context";
import { deriveKey } from "@/lib/keys";

export interface CloudEventEnvelope<T> {
  readonly specversion: "1.0";
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly subject: string;
  readonly time: string;
  readonly datacontenttype: "application/json";
  readonly data: T;
}

export interface DagEdge {
  readonly from: string;
  readonly to: string;
}

export interface DagValidationResult {
  readonly valid: boolean;
  readonly order: readonly string[];
  readonly cycleNodes: readonly string[];
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function computePayloadHash(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}

export function computeChainedAuditChecksum(
  previousChecksum: string,
  tenantId: string,
  status: string,
  payloadHash: string,
  hmacKey?: Uint8Array,
): string {
  const key = hmacKey ?? deriveKey("prod-audit-hmac");
  const material = `${previousChecksum}|${tenantId}|${status}|${payloadHash}`;
  return createHmac("sha256", key).update(material, "utf8").digest("hex");
}

export function verifyChainedAuditChecksum(
  expectedChecksum: string,
  previousChecksum: string,
  tenantId: string,
  status: string,
  payloadHash: string,
  hmacKey?: Uint8Array,
): boolean {
  const computed = computeChainedAuditChecksum(
    previousChecksum,
    tenantId,
    status,
    payloadHash,
    hmacKey,
  );
  const a = Buffer.from(expectedChecksum, "utf8");
  const b = Buffer.from(computed, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Kahn's topological sort DAG cycle validator.
 * Returns `valid: false` with remaining cyclic nodes if any cycle exists.
 */
export function validateDagAcyclic(
  nodes: readonly string[],
  edges: readonly DagEdge[],
): DagValidationResult {
  const uniqueNodes = Array.from(new Set(nodes));
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const node of uniqueNodes) {
    inDegree.set(node, 0);
    adjacency.set(node, []);
  }
  for (const edge of edges) {
    if (!inDegree.has(edge.from)) {
      inDegree.set(edge.from, 0);
      adjacency.set(edge.from, []);
    }
    if (!inDegree.has(edge.to)) {
      inDegree.set(edge.to, 0);
      adjacency.set(edge.to, []);
    }
    adjacency.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [node, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(node);
  }
  queue.sort();

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    const neighbors = [...(adjacency.get(current) ?? [])].sort();
    for (const next of neighbors) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  const totalNodes = inDegree.size;
  if (order.length < totalNodes) {
    const visited = new Set(order);
    const cycleNodes = Array.from(inDegree.keys())
      .filter((n) => !visited.has(n))
      .sort();
    return { valid: false, order, cycleNodes };
  }
  return { valid: true, order, cycleNodes: [] };
}

/**
 * The HTTP boundary has already charged the shared budget. All feature handlers
 * read the transaction's breaker decision and report the outcome on the same
 * context. Missing or mismatched scope must never create an independent budget.
 */
export class TenantResilienceController {
  private readonly isolated?: IsolatedController;

  constructor(maxFailures = 5, windowMs = 30_000, openDurationMs = 15_000, capacity = 60, refillPerSecond = 2) {
    // The isolated feature unit suites call domain handlers without an HTTP request.
    if (process.env.NODE_ENV === "test") {
      this.isolated = new IsolatedController(maxFailures, windowMs, openDurationMs, capacity, refillPerSecond);
    }
  }

  private scope(tenantId: string) {
    const state = studioContext.getStore();
    if (state && state.tenantId !== tenantId) throw new Error("Resilience scope mismatch");
    return state;
  }

  private detached() {
    if (!this.isolated || studioContext.getStore()) throw new Error("Studio request context required");
    return this.isolated;
  }

  isDegraded(tenantId: string, nowMs = Date.now()): boolean {
    return this.scope(tenantId)?.degraded ?? this.detached().isDegraded(tenantId, nowMs);
  }

  recordFailure(tenantId: string, nowMs = Date.now()): void {
    const state = this.scope(tenantId);
    if (state) state.failure = true;
    else this.detached().recordFailure(tenantId, nowMs);
  }

  recordSuccess(tenantId: string): void {
    const state = this.scope(tenantId);
    if (state) state.failure = false;
    else this.detached().recordSuccess(tenantId);
  }

  consumeRateLimit(tenantId: string, nowMs = Date.now()): boolean {
    return this.scope(tenantId) ? true : this.detached().consumeRateLimit(tenantId, nowMs);
  }

  setDegraded(tenantId: string, degraded: boolean): void {
    this.detached().setDegraded(tenantId, degraded);
  }

  resetTenant(tenantId: string): void {
    this.detached().resetTenant(tenantId);
  }
}

// Isolated handler fixtures own their own clocks and cannot override a live request.
class IsolatedController {
  private readonly failures = new Map<string, number[]>();
  private readonly openUntil = new Map<string, number>();
  private readonly degradedTenants = new Set<string>();
  private readonly buckets = new Map<string, { tokens: number; lastRefillMs: number }>();

  constructor(
    private readonly maxFailures = 5,
    private readonly windowMs = 30_000,
    private readonly openDurationMs = 15_000,
    private readonly rateLimitCapacity = 60,
    private readonly refillPerSecond = 2,
  ) {}

  setDegraded(tenantId: string, degraded: boolean): void {
    if (degraded) {
      this.degradedTenants.add(tenantId);
    } else {
      this.degradedTenants.delete(tenantId);
    }
  }

  isDegraded(tenantId: string, nowMs = Date.now()): boolean {
    if (this.degradedTenants.has(tenantId)) return true;
    const until = this.openUntil.get(tenantId);
    if (until !== undefined && nowMs < until) return true;
    return false;
  }

  recordFailure(tenantId: string, nowMs = Date.now()): void {
    const list = (this.failures.get(tenantId) ?? []).filter((ts) => nowMs - ts <= this.windowMs);
    list.push(nowMs);
    this.failures.set(tenantId, list);
    if (list.length >= this.maxFailures) {
      this.openUntil.set(tenantId, nowMs + this.openDurationMs);
    }
  }

  recordSuccess(tenantId: string): void {
    this.failures.delete(tenantId);
    this.openUntil.delete(tenantId);
  }

  consumeRateLimit(tenantId: string, nowMs = Date.now()): boolean {
    const existing = this.buckets.get(tenantId);
    if (!existing) {
      this.buckets.set(tenantId, { tokens: this.rateLimitCapacity - 1, lastRefillMs: nowMs });
      return true;
    }
    const elapsedSec = Math.max(0, (nowMs - existing.lastRefillMs) / 1000);
    const refilled = Math.min(
      this.rateLimitCapacity,
      existing.tokens + elapsedSec * this.refillPerSecond,
    );
    if (refilled < 1) {
      this.buckets.set(tenantId, { tokens: refilled, lastRefillMs: nowMs });
      return false;
    }
    this.buckets.set(tenantId, { tokens: refilled - 1, lastRefillMs: nowMs });
    return true;
  }

  resetTenant(tenantId: string): void {
    this.failures.delete(tenantId);
    this.openUntil.delete(tenantId);
    this.degradedTenants.delete(tenantId);
    this.buckets.delete(tenantId);
  }
}

export function buildCloudEvent<T>(
  type: string,
  source: string,
  subject: string,
  data: T,
): CloudEventEnvelope<T> {
  return {
    specversion: "1.0",
    id: randomUUID(),
    source,
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    data,
  };
}

export function createSseResponse(events: readonly CloudEventEnvelope<unknown>[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        const frame = `id: ${evt.id}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    },
  });
}

export function jsonNoStore(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export function measureLatencyMs(startMs: number): number {
  return Math.max(0, Math.round((performance.now() - startMs) * 100) / 100);
}
