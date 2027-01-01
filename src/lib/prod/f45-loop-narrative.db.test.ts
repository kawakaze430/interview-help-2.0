import { expect, it } from "vitest";
import { exercisePractice } from "@/test/practice";
import { handleF45List, handleF45Create, handleF45Patch, handleF45Get, handleF45Delete } from "./f45-loop-narrative";

const VALID_PAYLOAD = {
  loopKey: "staff-backend-loop-2026",
  rounds: [
    {
      roundNumber: 1,
      interviewerName: "Maya Lin",
      storyId: "star-db-sharding",
      storySummary:
        "Redesigned PostgreSQL sharding migration reducing checkout tail latency by forty percent",
      metricsUsed: ["p99 latency -40%"],
    },
    {
      roundNumber: 2,
      interviewerName: "David Okafor",
      storyId: "star-db-sharding",
      storySummary: "Repeated the database sharding migration win for checkout speed",
      metricsUsed: ["p99 latency -40%"],
    },
    {
      roundNumber: 3,
      interviewerName: "Priya Nair",
      storyId: "star-postgres-partition",
      storySummary:
        "Redesigned PostgreSQL sharding migration reducing checkout tail latency drastically",
      metricsUsed: ["throughput +2x"],
    },
  ],
  candidateStoryBank: [
    {
      storyId: "star-db-sharding",
      storySummary: "Redesigned PostgreSQL sharding migration reducing checkout tail latency",
      tags: ["scale"],
    },
    {
      storyId: "star-zero-downtime-auth",
      storySummary: "Built token rotation pipeline preventing session outages during key rotation",
      tags: ["security"],
    },
  ],
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/multi-round-loop-narrative-threader", "/api/v2/prod/loop-narrative"], VALID_PAYLOAD, {
  list: handleF45List,
  create: handleF45Create,
  get: handleF45Get,
  patch: handleF45Patch,
  archive: handleF45Delete,
});

it("reads only this author's other active sessions under the same loop ID", async () => {
  const { createTestClient } = await import("@/test/db");
  const { earlierRounds } = await import("./f45-loop-narrative");
  const db = createTestClient();
  const owner = { tenantId: crypto.randomUUID(), actorId: "first" };
  const data = { ...owner, loopKey: VALID_PAYLOAD.loopKey, duplicateWarningCnt: 0, payloadHash: "digest",
    payloadJson: VALID_PAYLOAD, resultJson: {}, auditChecksum: "checksum" };
  try {
    const session = await db.prodLoopNarrativeSession.create({ data: { ...data, idempotencyKey: "same" } });
    const current = await db.prodLoopNarrativeSession.create({ data: { ...data, idempotencyKey: "current" } });
    await db.prodLoopNarrativeSession.createMany({ data: [
      { ...data, idempotencyKey: "other", actorId: "second" },
      { ...data, idempotencyKey: "archived", deletedAt: new Date() },
      { ...data, idempotencyKey: "different", loopKey: "another-loop" },
    ] });
    const prior = await earlierRounds(db, owner, data.loopKey, current.id);
    expect(prior.rounds).toEqual(VALID_PAYLOAD.rounds);
    await db.prodLoopNarrativeSession.update({ where: { id: session.id }, data: { deletedAt: new Date() } });
    expect((await earlierRounds(db, owner, data.loopKey, current.id)).rounds).toEqual([]);
  } finally { await db.$disconnect(); }
});
