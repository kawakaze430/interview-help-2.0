import { describe, expect, it, vi } from "vitest";

import {
  PrismaBehavioralRedFlagAuditRepository,
  PrismaCodeGrillSessionRepository,
  PrismaOfflineCommuteDrillRepository,
  PrismaPipelineLeveragePlanRepository,
  PrismaThankYouFollowUpDraftRepository,
} from "@/lib/prod/batch13-repositories";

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

describe("Batch 13 live Prisma repositories (R06-F61 to R06-F65)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodOfflineCommuteDrill: makeDelegate(),
      prodThankYouFollowUpDraft: makeDelegate(),
      prodCodeGrillSession: makeDelegate(),
      prodPipelineLeveragePlan: makeDelegate(),
      prodBehavioralRedFlagAudit: makeDelegate(),
    };

    const f61 = new PrismaOfflineCommuteDrillRepository(mockDb as never);
    const f62 = new PrismaThankYouFollowUpDraftRepository(mockDb as never);
    const f63 = new PrismaCodeGrillSessionRepository(mockDb as never);
    const f64 = new PrismaPipelineLeveragePlanRepository(mockDb as never);
    const f65 = new PrismaBehavioralRedFlagAuditRepository(mockDb as never);

    await f61.list("tenant-a", 10);
    await f62.findById("tenant-a", "id-1");
    await f63.findByIdempotencyKey("tenant-a", "idem-1");
    await f64.softDelete("tenant-a", "id-1");
    await f65.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-65",
      payloadHash: "abc",
      status: "ANALYZED",
      flaggedCount: 2,
      iToWeRatioPct: 75,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodOfflineCommuteDrill.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodThankYouFollowUpDraft.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodCodeGrillSession.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodPipelineLeveragePlan.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodBehavioralRedFlagAudit.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodPipelineLeveragePlan: delegate };
    const repo = new PrismaPipelineLeveragePlanRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "ALIGNED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
