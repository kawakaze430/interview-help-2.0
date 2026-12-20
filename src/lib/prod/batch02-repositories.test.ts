import { describe, expect, it, vi } from "vitest";

import {
  PrismaAiRoutingTraceRepository,
  PrismaCoachReviewRepository,
  PrismaFunnelAnalyticsRepository,
  PrismaJobClipperRepository,
  PrismaRebacIncidentRepository,
} from "./batch02-repositories";

function makeMockDelegate() {
  const row = {
    id: "row-1",
    tenantId: "tenant-1",
    actorId: "actor-1",
    idempotencyKey: "idem-1",
    payloadHash: "hash-1",
    status: "COMPLETED",
    version: 1,
    payloadJson: { a: 1 },
    resultJson: { b: 2 },
    auditChecksum: "chk-1",
    degradedFallbackUsed: false,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  return {
    findUnique: vi.fn().mockResolvedValue(row),
    findFirst: vi.fn().mockResolvedValue(row),
    findMany: vi.fn().mockResolvedValue([row]),
    create: vi.fn().mockResolvedValue(row),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
}

describe("Batch 2 live Prisma repositories", () => {
  it("scopes all five repositories by tenantId, deletedAt: null, and expectedVersion", async () => {
    const mockDb = {
      prodJobClipperQuery: makeMockDelegate(),
      prodFunnelAnalyticsRun: makeMockDelegate(),
      prodCoachReviewSession: makeMockDelegate(),
      prodRebacIncident: makeMockDelegate(),
      prodAiRoutingTrace: makeMockDelegate(),
    };

    const f06 = new PrismaJobClipperRepository(mockDb as never);
    const f07 = new PrismaFunnelAnalyticsRepository(mockDb as never);
    const f08 = new PrismaCoachReviewRepository(mockDb as never);
    const f09 = new PrismaRebacIncidentRepository(mockDb as never);
    const f10 = new PrismaAiRoutingTraceRepository(mockDb as never);

    await f06.findById("tenant-1", "row-1");
    expect(mockDb.prodJobClipperQuery.findFirst).toHaveBeenCalledWith({
      where: { id: "row-1", tenantId: "tenant-1", deletedAt: null },
    });

    await f07.list("tenant-1", 25);
    expect(mockDb.prodFunnelAnalyticsRun.findMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: 25,
    });

    await f08.updateWithVersion({
      tenantId: "tenant-1",
      id: "row-1",
      expectedVersion: 1,
      status: "COMPLETED",
      payloadHash: "h2",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c2",
      degradedFallbackUsed: false,
      abiVersion: "v2",
    });
    expect(mockDb.prodCoachReviewSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "row-1", tenantId: "tenant-1", version: 1, deletedAt: null },
      }),
    );

    const deletedF09 = await f09.softDelete("tenant-1", "row-1");
    expect(deletedF09).toBe(true);
    expect(mockDb.prodRebacIncident.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "row-1", tenantId: "tenant-1", deletedAt: null },
      }),
    );

    await f10.create({
      tenantId: "tenant-1",
      actorId: "actor-1",
      idempotencyKey: "idem-10",
      payloadHash: "h10",
      status: "COMPLETED",
      selectedModel: "gemini-2.5-pro",
      dlpRedactionsCount: 2,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c10",
      degradedFallbackUsed: false,
    });
    expect(mockDb.prodAiRoutingTrace.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic lock version mismatch (count === 0)", async () => {
    const delegate = makeMockDelegate();
    delegate.updateMany.mockResolvedValueOnce({ count: 0 });
    const repo = new PrismaJobClipperRepository({ prodJobClipperQuery: delegate } as never);
    const updated = await repo.updateWithVersion({
      tenantId: "tenant-1",
      id: "row-1",
      expectedVersion: 99,
      status: "COMPLETED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });
    expect(updated).toBeNull();
  });
});
