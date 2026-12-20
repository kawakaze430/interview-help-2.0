import { describe, expect, it, vi } from "vitest";

import {
  PrismaCiQualitySnapshotRepository,
  PrismaCloudEventOutboxRepository,
  PrismaMcpToolInvocationRepository,
  PrismaSearchSyncCheckpointRepository,
  PrismaTelemetrySloRepository,
} from "./batch03-repositories";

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

describe("Batch 3 live Prisma repositories", () => {
  it("scopes all five repositories by tenantId, deletedAt: null, and expectedVersion", async () => {
    const mockDb = {
      prodTelemetrySloWindow: makeMockDelegate(),
      prodMcpToolInvocation: makeMockDelegate(),
      prodCloudEventOutbox: makeMockDelegate(),
      prodSearchSyncCheckpoint: makeMockDelegate(),
      prodCiQualitySnapshot: makeMockDelegate(),
    };

    const f11 = new PrismaTelemetrySloRepository(mockDb as never);
    const f12 = new PrismaMcpToolInvocationRepository(mockDb as never);
    const f13 = new PrismaCloudEventOutboxRepository(mockDb as never);
    const f14 = new PrismaSearchSyncCheckpointRepository(mockDb as never);
    const f15 = new PrismaCiQualitySnapshotRepository(mockDb as never);

    await f11.findById("tenant-1", "row-1");
    expect(mockDb.prodTelemetrySloWindow.findFirst).toHaveBeenCalledWith({
      where: { id: "row-1", tenantId: "tenant-1", deletedAt: null },
    });

    await f12.list("tenant-1", 20);
    expect(mockDb.prodMcpToolInvocation.findMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: 20,
    });

    await f13.updateWithVersion({
      tenantId: "tenant-1",
      id: "row-1",
      expectedVersion: 1,
      status: "DISPATCHED",
      payloadHash: "h2",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c2",
      degradedFallbackUsed: false,
      dispatchAttempt: 2,
    });
    expect(mockDb.prodCloudEventOutbox.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "row-1", tenantId: "tenant-1", version: 1, deletedAt: null },
      }),
    );

    const deletedF14 = await f14.softDelete("tenant-1", "row-1");
    expect(deletedF14).toBe(true);
    expect(mockDb.prodSearchSyncCheckpoint.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "row-1", tenantId: "tenant-1", deletedAt: null },
      }),
    );

    await f15.create({
      tenantId: "tenant-1",
      actorId: "actor-1",
      idempotencyKey: "idem-15",
      payloadHash: "h15",
      status: "COMPLETED",
      pipelineId: "ci-main",
      driftCount: 0,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c15",
      degradedFallbackUsed: false,
    });
    expect(mockDb.prodCiQualitySnapshot.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic lock version mismatch (count === 0)", async () => {
    const delegate = makeMockDelegate();
    delegate.updateMany.mockResolvedValueOnce({ count: 0 });
    const repo = new PrismaTelemetrySloRepository({ prodTelemetrySloWindow: delegate } as never);
    const updated = await repo.updateWithVersion({
      tenantId: "tenant-1",
      id: "row-1",
      expectedVersion: 42,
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
