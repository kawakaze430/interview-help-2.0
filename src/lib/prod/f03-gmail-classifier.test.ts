import { randomBytes, randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/gmail-auto-stage-classifier/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/gmail-auto-stage-classifier/[id]/stream/route";
import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/gmail-auto-stage-classifier/route";
import * as shortItemRoute from "@/app/api/v2/prod/gmail-classifier/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/gmail-classifier/[id]/stream/route";
import * as shortCollectionRoute from "@/app/api/v2/prod/gmail-classifier/route";
import {
  signProdBearerToken,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import {
  computePayloadHash,
  TenantResilienceController,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  GmailSyncRow,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import {
  classifyGmailRecruitingStage,
  compactCrdtSnapshot,
  compareVectorClocks,
  createInitialCrdtState,
  F03_CLOUDEVENT_TYPE,
  F03_FEATURE_CODE,
  handleF03Create,
  handleF03Delete,
  handleF03Get,
  handleF03List,
  handleF03Patch,
  handleF03Stream,
  reconcileLwwElementMap,
  type CrdtDelta,
  type F03HandlerDeps,
  type RecruitingStage,
} from "@/lib/prod/f03-gmail-classifier";

class TestGmailStageSyncRepository
  implements FeatureStateRepository<GmailSyncRow, { stage: string; lamportClock: number }>
{
  private readonly rows = new Map<string, GmailSyncRow>();

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<GmailSyncRow | null> {
    for (const row of this.rows.values()) {
      if (row.tenantId === tenantId && row.idempotencyKey === idempotencyKey) {
        return row;
      }
    }
    return null;
  }

  async findById(tenantId: string, id: string): Promise<GmailSyncRow | null> {
    const row = this.rows.get(id);
    if (!row || row.tenantId !== tenantId || row.deletedAt !== null) {
      return null;
    }
    return row;
  }

  async list(tenantId: string, limit = 50): Promise<GmailSyncRow[]> {
    const matching = Array.from(this.rows.values())
      .filter((r) => r.tenantId === tenantId && r.deletedAt === null)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return matching.slice(0, Math.min(Math.max(limit, 1), 100));
  }

  async create(
    input: CreateStateInput & { stage: string; lamportClock: number },
  ): Promise<GmailSyncRow> {
    const now = new Date();
    const row: GmailSyncRow = {
      id: randomUUID(),
      tenantId: input.tenantId,
      actorId: input.actorId,
      idempotencyKey: input.idempotencyKey,
      payloadHash: input.payloadHash,
      status: input.status,
      version: 1,
      payloadJson: input.payloadJson,
      resultJson: input.resultJson,
      auditChecksum: input.auditChecksum,
      degradedFallbackUsed: input.degradedFallbackUsed,
      stage: input.stage,
      lamportClock: input.lamportClock,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return row;
  }

  async updateWithVersion(
    input: UpdateStateInput & { stage?: string; lamportClock?: number },
  ): Promise<GmailSyncRow | null> {
    const existing = this.rows.get(input.id);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.deletedAt !== null ||
      existing.version !== input.expectedVersion
    ) {
      return null;
    }
    const updated: GmailSyncRow = {
      ...existing,
      status: input.status,
      payloadHash: input.payloadHash,
      payloadJson: input.payloadJson,
      resultJson: input.resultJson,
      auditChecksum: input.auditChecksum,
      degradedFallbackUsed: input.degradedFallbackUsed,
      stage: input.stage ?? existing.stage,
      lamportClock: input.lamportClock ?? existing.lamportClock,
      version: existing.version + 1,
      updatedAt: new Date(),
    };
    this.rows.set(updated.id, updated);
    return updated;
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const existing = this.rows.get(id);
    if (!existing || existing.tenantId !== tenantId || existing.deletedAt !== null) {
      return false;
    }
    this.rows.set(id, {
      ...existing,
      deletedAt: new Date(),
      status: "ARCHIVED",
      updatedAt: new Date(),
    });
    return true;
  }
}

class TestUsageLedgerRepository implements ProdUsageLedgerRepository {
  public readonly entries: Array<{
    tenantId: string;
    featureCode: string;
    resourceId: string;
    actorId: string;
    unitsConsumed: number;
  }> = [];

  async recordUsage(input: {
    tenantId: string;
    featureCode: string;
    resourceId: string;
    actorId: string;
    unitsConsumed: number;
  }): Promise<void> {
    this.entries.push({ ...input });
  }

  async sumUsage(tenantId: string, featureCode: string): Promise<number> {
    return this.entries
      .filter((e) => e.tenantId === tenantId && e.featureCode === featureCode)
      .reduce((acc, e) => acc + e.unitsConsumed, 0);
  }
}

function createHarness(rateLimitCapacity = 60) {
  const bearerKey = new Uint8Array(randomBytes(32));
  const auditHmacKey = new Uint8Array(randomBytes(32));
  const repository = new TestGmailStageSyncRepository();
  const usageLedger = new TestUsageLedgerRepository();
  const resilience = new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0);

  const authDeps: Partial<ProdAuthDeps> = {
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => null,
    getSessionFn: async () => null,
    getBearerSigningKey: () => bearerKey,
    now: () => new Date(),
  };

  const deps: F03HandlerDeps = {
    repository,
    usageLedger,
    resilience,
    authDeps,
    auditHmacKey,
  };

  function makeAuthHeader(
    tenantId: string,
    actorId: string,
    roles: readonly ProdRole[],
  ): Record<string, string> {
    const token = signProdBearerToken(
      {
        tenantId,
        actorId,
        roles,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      bearerKey,
    );
    return { Authorization: `Bearer ${token}` };
  }

  return { deps, repository, usageLedger, resilience, auditHmacKey, makeAuthHeader };
}

function buildValidPayload(overrides: Record<string, unknown> = {}) {
  return {
    applicationId: "app-101",
    companyName: "Acme Robotics",
    roleTitle: "Staff Platform Engineer",
    message: {
      messageId: "msg-001",
      threadId: "thr-001",
      sender: "recruiting@greenhouse.io",
      subject: "Technical Interview Invitation - Staff Platform Engineer",
      snippet: "We would like to schedule your live coding and system design round.",
      bodyText: "Please pick a slot for your 60-minute technical interview on CoderPad.",
      labels: ["INBOX", "RECRUITING"],
    },
    nodeId: "node-alpha",
    lamportClock: 2,
    vectorClock: { "node-alpha": 2 },
    ...overrides,
  };
}

describe("R06-F03 Gmail Auto-Stage Classifier", () => {
  describe("Pure Deterministic Stage Classifier", () => {
    const stageCases: ReadonlyArray<{
      readonly expected: RecruitingStage;
      readonly sender: string;
      readonly subject: string;
      readonly snippet: string;
    }> = [
      {
        expected: "APPLIED",
        sender: "no-reply@greenhouse.io",
        subject: "Thank you for applying to Acme",
        snippet: "We received your application confirmation for Senior Engineer.",
      },
      {
        expected: "RECRUITER_SCREEN",
        sender: "talent@lever.co",
        subject: "Recruiter Screen - Quick Intro Call",
        snippet: "Let's schedule a 15-minute call to chat about your background.",
      },
      {
        expected: "TECHNICAL_INTERVIEW",
        sender: "interviews@ashbyhq.com",
        subject: "Technical Interview & Coding Challenge",
        snippet: "Complete your CoderPad live coding and system design interview.",
      },
      {
        expected: "ONSITE_LOOP",
        sender: "coord@workday.com",
        subject: "Virtual Onsite Loop Schedule - Final Round",
        snippet: "Here is your panel interview schedule for the full loop.",
      },
      {
        expected: "OFFER",
        sender: "hr@acme.com",
        subject: "Formal Offer Letter - Staff Engineer",
        snippet: "We are pleased to offer you a compensation package with base salary and equity grant.",
      },
      {
        expected: "REJECTED",
        sender: "noreply@icims.com",
        subject: "Update on your application",
        snippet: "Unfortunately we have decided not to move forward and are pursuing other candidates.",
      },
      {
        expected: "WITHDRAWN",
        sender: "candidate@example.com",
        subject: "Re: Application Status - Withdrawing my application",
        snippet: "I have accepted another offer and am withdrawing from consideration.",
      },
      {
        expected: "UNCLASSIFIED",
        sender: "newsletter@digest.example.com",
        subject: "Weekly Engineering Reading List",
        snippet: "Top distributed systems papers to read this weekend.",
      },
    ];

    for (const tc of stageCases) {
      it(`classifies ${tc.expected} deterministically`, () => {
        const result = classifyGmailRecruitingStage({
          messageId: `m-${tc.expected}`,
          threadId: `t-${tc.expected}`,
          sender: tc.sender,
          subject: tc.subject,
          snippet: tc.snippet,
          labels: [],
        });

        expect(result.stage).toBe(tc.expected);
        expect(result.degradedFallbackUsed).toBe(false);
        expect(result.classifierMode).toBe("full_deterministic");
        expect(result.confidence).toBeGreaterThanOrEqual(0.1);
        expect(result.confidence).toBeLessThanOrEqual(0.99);
      });
    }

    it("detects ATS vendors from sender domain", () => {
      const res = classifyGmailRecruitingStage({
        messageId: "m-ats",
        threadId: "t-ats",
        sender: "jobs@greenhouse.io",
        subject: "Application Confirmation",
        snippet: "Thank you for applying",
        labels: [],
      });
      expect(res.atsVendorDetected).toBe("greenhouse");
    });
  });

  describe("CRDT LWW-Element-Map Reconciler, Causal Ordering & Compaction", () => {
    it("is commutative, associative, and idempotent across out-of-order deltas", () => {
      const base = createInitialCrdtState("node-a", 1, { "node-a": 1 });
      const deltaA: CrdtDelta = {
        key: "stage",
        value: "TECHNICAL_INTERVIEW",
        lamport: 5,
        nodeId: "node-a",
        tombstone: false,
        vectorClock: { "node-a": 5, "node-b": 2 },
      };
      const deltaB: CrdtDelta = {
        key: "stage",
        value: "ONSITE_LOOP",
        lamport: 5,
        nodeId: "node-b",
        tombstone: false,
        vectorClock: { "node-a": 3, "node-b": 5 },
      };
      const deltaC: CrdtDelta = {
        key: "notes",
        value: "panel confirmed",
        lamport: 4,
        nodeId: "node-c",
        tombstone: false,
      };

      const order1 = reconcileLwwElementMap(base, [deltaA, deltaB, deltaC]);
      const order2 = reconcileLwwElementMap(base, [deltaC, deltaB, deltaA]);
      const replayed = reconcileLwwElementMap(order1.state, [deltaA, deltaB, deltaC]);

      expect(order1.state.snapshotHash).toBe(order2.state.snapshotHash);
      expect(order1.state.entries.stage?.value).toBe("ONSITE_LOOP");
      expect(order1.state.entries.stage?.nodeId).toBe("node-b");
      expect(replayed.state.snapshotHash).toBe(order1.state.snapshotHash);
      expect(replayed.appliedCount).toBe(0);
    });

    it("detects vector-clock causal relations accurately", () => {
      expect(compareVectorClocks({ a: 1, b: 2 }, { a: 1, b: 2 })).toBe("equal");
      expect(compareVectorClocks({ a: 1, b: 1 }, { a: 1, b: 2 })).toBe("before");
      expect(compareVectorClocks({ a: 2, b: 2 }, { a: 1, b: 2 })).toBe("after");
      expect(compareVectorClocks({ a: 2, b: 1 }, { a: 1, b: 2 })).toBe("concurrent");
    });

    it("deterministically compacts tombstoned entries", () => {
      const base = createInitialCrdtState("node-a", 1);
      const reconciled = reconcileLwwElementMap(base, [
        { key: "temp_flag", value: "x", lamport: 2, nodeId: "node-a", tombstone: false },
        { key: "temp_flag", value: null, lamport: 3, nodeId: "node-a", tombstone: true },
        { key: "stage", value: "OFFER", lamport: 4, nodeId: "node-a", tombstone: false },
      ]);

      expect(reconciled.state.entries.temp_flag?.tombstone).toBe(true);

      const compacted = compactCrdtSnapshot(reconciled.state, 4);
      expect(compacted.entries.temp_flag).toBeUndefined();
      expect(compacted.entries.stage?.value).toBe("OFFER");
      expect(compacted.compactedTombstones).toBe(1);
    });
  });

  describe("Authentication, RBAC, Tenant Isolation & Input Validation", () => {
    it("returns 401 when unauthenticated or when only spoofable headers are provided", async () => {
      const { deps } = createHarness();

      const unauthReq = new Request("https://app.test/api/v2/prod/gmail-classifier", {
        method: "GET",
      });
      const unauthRes = await handleF03List(unauthReq, deps);
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get("cache-control")).toBe("no-store");

      const spoofReq = new Request("https://app.test/api/v2/prod/gmail-classifier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-actor-id": "spoofed-admin",
          "x-actor-roles": "owner,admin",
          "x-actor-permissions": "*",
          "x-roles": "owner",
          "x-tenant-id": "tenant-a",
        },
        body: JSON.stringify(buildValidPayload()),
      });
      const spoofRes = await handleF03Create(spoofReq, deps);
      expect(spoofRes.status).toBe(401);
    });

    it("returns 403 for viewer attempting writes/deletes and for cross-tenant attempts", async () => {
      const { deps, makeAuthHeader } = createHarness();

      const viewerPost = new Request("https://app.test/api/v2/prod/gmail-classifier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...makeAuthHeader("tenant-a", "user-viewer", ["viewer"]),
        },
        body: JSON.stringify(buildValidPayload()),
      });
      expect((await handleF03Create(viewerPost, deps)).status).toBe(403);

      const crossTenantHeaderReq = new Request("https://app.test/api/v2/prod/gmail-classifier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tenant-id": "tenant-b",
          ...makeAuthHeader("tenant-a", "user-member", ["member"]),
        },
        body: JSON.stringify(buildValidPayload()),
      });
      expect((await handleF03Create(crossTenantHeaderReq, deps)).status).toBe(403);

      const crossTenantBodyReq = new Request("https://app.test/api/v2/prod/gmail-classifier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...makeAuthHeader("tenant-a", "user-member", ["member"]),
        },
        body: JSON.stringify(buildValidPayload({ targetTenantId: "tenant-b" })),
      });
      expect((await handleF03Create(crossTenantBodyReq, deps)).status).toBe(403);
    });

    it("returns 400 on malformed JSON and Zod schema validation errors", async () => {
      const { deps, makeAuthHeader } = createHarness();

      const badJsonReq = new Request("https://app.test/api/v2/prod/gmail-classifier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...makeAuthHeader("tenant-a", "user-1", ["member"]),
        },
        body: "{bad-json",
      });
      expect((await handleF03Create(badJsonReq, deps)).status).toBe(400);

      const badSchemaReq = new Request("https://app.test/api/v2/prod/gmail-classifier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...makeAuthHeader("tenant-a", "user-1", ["member"]),
        },
        body: JSON.stringify({ companyName: "" }),
      });
      const badSchemaRes = await handleF03Create(badSchemaReq, deps);
      expect(badSchemaRes.status).toBe(400);
    });
  });

  describe("Lifecycle: Create, Idempotency, Optimistic PATCH, Soft DELETE, Usage Ledger & SSE", () => {
    it("handles 201 create, 200 idempotent replay, 409 idempotency conflict, 200 PATCH, 409 stale expectedVersion, 200 soft DELETE, 404 resurrection blocked, and immutable usage ledger", async () => {
      const { deps, usageLedger, auditHmacKey, makeAuthHeader } = createHarness();
      const auth = makeAuthHeader("tenant-a", "actor-1", ["member"]);
      const payload = buildValidPayload();

      // 1. Create -> 201
      const createRes = await handleF03Create(
        new Request("https://app.test/api/v2/prod/gmail-classifier", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-f03-001",
            ...auth,
          },
          body: JSON.stringify(payload),
        }),
        deps,
      );
      expect(createRes.status).toBe(201);
      expect(createRes.headers.get("cache-control")).toBe("no-store");
      const created = (await createRes.json()) as {
        id: string;
        stage: string;
        version: number;
        auditChecksum: string;
        payload: unknown;
        status: string;
        event: { type: string };
      };
      expect(created.stage).toBe("TECHNICAL_INTERVIEW");
      expect(created.version).toBe(1);
      expect(created.event.type).toBe(F03_CLOUDEVENT_TYPE);
      expect(
        verifyChainedAuditChecksum(
          created.auditChecksum,
          "GENESIS",
          "tenant-a",
          created.status,
          computePayloadHash(created.payload),
          auditHmacKey,
        ),
      ).toBe(true);
      expect(await usageLedger.sumUsage("tenant-a", F03_FEATURE_CODE)).toBe(1);

      // 2. Idempotent replay with same key + same payload -> 200, no extra billing
      const replayRes = await handleF03Create(
        new Request("https://app.test/api/v2/prod/gmail-classifier", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-f03-001",
            ...auth,
          },
          body: JSON.stringify(payload),
        }),
        deps,
      );
      expect(replayRes.status).toBe(200);
      const replayed = (await replayRes.json()) as { id: string; idempotentReplay: boolean };
      expect(replayed.id).toBe(created.id);
      expect(replayed.idempotentReplay).toBe(true);
      expect(await usageLedger.sumUsage("tenant-a", F03_FEATURE_CODE)).toBe(1);

      // 3. Idempotency conflict with same key + different payload -> 409
      const conflictRes = await handleF03Create(
        new Request("https://app.test/api/v2/prod/gmail-classifier", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-f03-001",
            ...auth,
          },
          body: JSON.stringify(buildValidPayload({ companyName: "Different Corp" })),
        }),
        deps,
      );
      expect(conflictRes.status).toBe(409);

      // 4. Cross-tenant GET -> 404
      const otherTenantGet = await handleF03Get(
        new Request(`https://app.test/api/v2/prod/gmail-classifier/${created.id}`, {
          method: "GET",
          headers: makeAuthHeader("tenant-b", "actor-2", ["owner"]),
        }),
        created.id,
        deps,
      );
      expect(otherTenantGet.status).toBe(404);

      // 5. PATCH with valid expectedVersion -> 200
      const patchRes = await handleF03Patch(
        new Request(`https://app.test/api/v2/prod/gmail-classifier/${created.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...auth,
          },
          body: JSON.stringify({
            expectedVersion: 1,
            manualStageOverride: "ONSITE_LOOP",
            compactSnapshot: true,
            deltas: [
              {
                key: "ephemeral_note",
                value: null,
                lamport: 3,
                nodeId: "node-alpha",
                tombstone: true,
              },
            ],
          }),
        }),
        created.id,
        deps,
      );
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        stage: string;
        version: number;
        auditChecksum: string;
        status: string;
        payload: unknown;
      };
      expect(patched.stage).toBe("ONSITE_LOOP");
      expect(patched.version).toBe(2);
      expect(
        verifyChainedAuditChecksum(
          patched.auditChecksum,
          created.auditChecksum,
          "tenant-a",
          patched.status,
          computePayloadHash(patched.payload),
          auditHmacKey,
        ),
      ).toBe(true);
      expect(await usageLedger.sumUsage("tenant-a", F03_FEATURE_CODE)).toBe(2);

      // 6. PATCH with stale expectedVersion -> 409
      const stalePatchRes = await handleF03Patch(
        new Request(`https://app.test/api/v2/prod/gmail-classifier/${created.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...auth,
          },
          body: JSON.stringify({
            expectedVersion: 1,
            manualStageOverride: "OFFER",
          }),
        }),
        created.id,
        deps,
      );
      expect(stalePatchRes.status).toBe(409);

      // 7. SSE CloudEvents stream -> 200
      const streamRes = await handleF03Stream(
        new Request(`https://app.test/api/v2/prod/gmail-classifier/${created.id}/stream`, {
          method: "GET",
          headers: auth,
        }),
        created.id,
        deps,
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      expect(streamRes.headers.get("cache-control")).toBe("no-store");
      const sseText = await streamRes.text();
      expect(sseText).toContain(`event: ${F03_CLOUDEVENT_TYPE}`);
      expect(sseText).toContain(created.id);

      // 8. Soft DELETE -> 200, immutable usage ledger preserved
      const deleteRes = await handleF03Delete(
        new Request(`https://app.test/api/v2/prod/gmail-classifier/${created.id}`, {
          method: "DELETE",
          headers: auth,
        }),
        created.id,
        deps,
      );
      expect(deleteRes.status).toBe(200);
      const deletedBody = (await deleteRes.json()) as { deleted: boolean; usageRefunded: boolean };
      expect(deletedBody.deleted).toBe(true);
      expect(deletedBody.usageRefunded).toBe(false);
      expect(await usageLedger.sumUsage("tenant-a", F03_FEATURE_CODE)).toBe(2);

      // 9. Deleted record returns 404 on GET and blocks idempotency resurrection
      const afterDeleteGet = await handleF03Get(
        new Request(`https://app.test/api/v2/prod/gmail-classifier/${created.id}`, {
          method: "GET",
          headers: auth,
        }),
        created.id,
        deps,
      );
      expect(afterDeleteGet.status).toBe(404);

      const resurrectRes = await handleF03Create(
        new Request("https://app.test/api/v2/prod/gmail-classifier", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-f03-001",
            ...auth,
          },
          body: JSON.stringify(payload),
        }),
        deps,
      );
      expect(resurrectRes.status).toBe(404);
    });
  });

  describe("Rate Limiting & Degraded Fallback (< 500ms)", () => {
    it("enforces per-tenant 429 rate limits", async () => {
      const { deps, makeAuthHeader } = createHarness(2);
      const auth = makeAuthHeader("tenant-rl", "actor-rl", ["member"]);

      const r1 = await handleF03List(
        new Request("https://app.test/api/v2/prod/gmail-classifier", { headers: auth }),
        deps,
      );
      const r2 = await handleF03List(
        new Request("https://app.test/api/v2/prod/gmail-classifier", { headers: auth }),
        deps,
      );
      const r3 = await handleF03List(
        new Request("https://app.test/api/v2/prod/gmail-classifier", { headers: auth }),
        deps,
      );

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(r3.headers.get("cache-control")).toBe("no-store");
    });

    it("executes per-tenant degraded fallback in under 500ms without affecting other tenants", async () => {
      const { deps, resilience, makeAuthHeader } = createHarness();
      resilience.setDegraded("tenant-degraded", true);

      const start = performance.now();
      const degradedRes = await handleF03Create(
        new Request("https://app.test/api/v2/prod/gmail-classifier", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...makeAuthHeader("tenant-degraded", "actor-d", ["member"]),
          },
          body: JSON.stringify(buildValidPayload()),
        }),
        deps,
      );
      const elapsed = performance.now() - start;

      expect(degradedRes.status).toBe(201);
      expect(elapsed).toBeLessThan(500);
      const degradedBody = (await degradedRes.json()) as {
        degradedFallbackUsed: boolean;
        latencyMs: number;
        status: string;
      };
      expect(degradedBody.degradedFallbackUsed).toBe(true);
      expect(degradedBody.status).toBe("DEGRADED_CLASSIFIED");
      expect(degradedBody.latencyMs).toBeLessThan(500);

      const healthyRes = await handleF03Create(
        new Request("https://app.test/api/v2/prod/gmail-classifier", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...makeAuthHeader("tenant-healthy", "actor-h", ["member"]),
          },
          body: JSON.stringify(buildValidPayload()),
        }),
        deps,
      );
      expect(healthyRes.status).toBe(201);
      const healthyBody = (await healthyRes.json()) as { degradedFallbackUsed: boolean };
      expect(healthyBody.degradedFallbackUsed).toBe(false);
    });
  });

  describe("Next.js Route Export Hygiene", () => {
    it("exports ONLY runtime and allowed HTTP verbs on short & roadmap slug routes", () => {
      expect(Object.keys(shortCollectionRoute).sort()).toEqual(["GET", "POST", "runtime"]);
      expect(Object.keys(shortItemRoute).sort()).toEqual(["DELETE", "GET", "PATCH", "runtime"]);
      expect(Object.keys(shortStreamRoute).sort()).toEqual(["GET", "runtime"]);

      expect(Object.keys(slugCollectionRoute).sort()).toEqual(["GET", "POST", "runtime"]);
      expect(Object.keys(slugItemRoute).sort()).toEqual(["DELETE", "GET", "PATCH", "runtime"]);
      expect(Object.keys(slugStreamRoute).sort()).toEqual(["GET", "runtime"]);

      expect(shortCollectionRoute.runtime).toBe("nodejs");
      expect(shortItemRoute.runtime).toBe("nodejs");
      expect(shortStreamRoute.runtime).toBe("nodejs");
      expect(slugCollectionRoute.runtime).toBe("nodejs");
      expect(slugItemRoute.runtime).toBe("nodejs");
      expect(slugStreamRoute.runtime).toBe("nodejs");
    });
  });
});
