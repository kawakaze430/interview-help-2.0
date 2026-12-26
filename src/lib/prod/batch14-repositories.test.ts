import { describe, expect, it, vi } from "vitest";

import {
  PrismaAdaptivePrepPlanRepository,
  PrismaBilingualSwitchDrillRepository,
  PrismaEyeContactFramingCheckRepository,
  PrismaReferenceBriefPackRepository,
  PrismaRejectionAutopsyRepository,
} from "@/lib/prod/batch14-repositories";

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

describe("Batch 14 live Prisma repositories (R06-F66 to R06-F70)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodEyeContactFramingCheck: makeDelegate(),
      prodAdaptivePrepPlan: makeDelegate(),
      prodReferenceBriefPack: makeDelegate(),
      prodRejectionAutopsy: makeDelegate(),
      prodBilingualSwitchDrill: makeDelegate(),
    };

    const f66 = new PrismaEyeContactFramingCheckRepository(mockDb as never);
    const f67 = new PrismaAdaptivePrepPlanRepository(mockDb as never);
    const f68 = new PrismaReferenceBriefPackRepository(mockDb as never);
    const f69 = new PrismaRejectionAutopsyRepository(mockDb as never);
    const f70 = new PrismaBilingualSwitchDrillRepository(mockDb as never);

    await f66.list("tenant-a", 10);
    await f67.findById("tenant-a", "id-1");
    await f68.findByIdempotencyKey("tenant-a", "idem-1");
    await f69.softDelete("tenant-a", "id-1");
    await f70.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-70",
      payloadHash: "abc",
      status: "COMPLETED",
      primaryLocale: "en-US",
      secondaryLocale: "hi-IN",
      switchLatencyMs: 240,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodEyeContactFramingCheck.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodAdaptivePrepPlan.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodReferenceBriefPack.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodRejectionAutopsy.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodBilingualSwitchDrill.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodAdaptivePrepPlan: delegate };
    const repo = new PrismaAdaptivePrepPlanRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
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
