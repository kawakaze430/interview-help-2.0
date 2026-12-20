import { describe, expect, it, vi } from "vitest";

import {
  PrismaAutonomousNlExecutionRepository,
  PrismaCultureSignalMatrixRepository,
  PrismaMcpCareerCoachSessionRepository,
  PrismaOpenWeightGpuPlanRepository,
  PrismaReadinessIndexSyncRepository,
} from "@/lib/prod/batch16-repositories";

function makeDelegate() {
  return {
    findUnique: vi.fn().mockResolvedValue(null),
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockImplementation(async ({ data }) => ({
      id: "rec-1",
      version: 1,
      deletedAt: null,
      createdAt: new Date("2026-12-18T00:00:00Z"),
      updatedAt: new Date("2026-12-18T00:00:00Z"),
      ...data,
    })),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
}

describe("Batch 16 live Prisma repositories (R06-F76 to R06-F80)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodCultureSignalMatrix: makeDelegate(),
      prodMcpCareerCoachSession: makeDelegate(),
      prodReadinessIndexSync: makeDelegate(),
      prodOpenWeightGpuPlan: makeDelegate(),
      prodAutonomousNlExecution: makeDelegate(),
    };

    const f76 = new PrismaCultureSignalMatrixRepository(mockDb as never);
    const f77 = new PrismaMcpCareerCoachSessionRepository(mockDb as never);
    const f78 = new PrismaReadinessIndexSyncRepository(mockDb as never);
    const f79 = new PrismaOpenWeightGpuPlanRepository(mockDb as never);
    const f80 = new PrismaAutonomousNlExecutionRepository(mockDb as never);

    await f76.list("tenant-a", 10);
    await f77.findById("tenant-a", "id-1");
    await f78.findByIdempotencyKey("tenant-a", "idem-1");
    await f79.softDelete("tenant-a", "id-1");
    await f80.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-80",
      payloadHash: "abc",
      status: "PLANNED",
      stepCount: 2,
      dagAcyclicVerified: true,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodCultureSignalMatrix.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodMcpCareerCoachSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodReadinessIndexSync.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodOpenWeightGpuPlan.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodAutonomousNlExecution.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodAutonomousNlExecution: delegate };
    const repo = new PrismaAutonomousNlExecutionRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "APPROVED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
