import { describe, expect, it, vi } from "vitest";

import {
  PrismaBlindPeerSwapMatchRepository,
  PrismaCompNegotiationRoleplayRepository,
  PrismaExecAmbiguityDrillRepository,
  PrismaStoryAntiRepetitionGuardRepository,
  PrismaTakeHomeRepoReviewRepository,
} from "@/lib/prod/batch11-repositories";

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

describe("Batch 11 live Prisma repositories (R06-F51 to R06-F55)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodTakeHomeRepoReview: makeDelegate(),
      prodStoryAntiRepetitionGuard: makeDelegate(),
      prodExecAmbiguityDrill: makeDelegate(),
      prodCompNegotiationRoleplay: makeDelegate(),
      prodBlindPeerSwapMatch: makeDelegate(),
    };

    const f51 = new PrismaTakeHomeRepoReviewRepository(mockDb as never);
    const f52 = new PrismaStoryAntiRepetitionGuardRepository(mockDb as never);
    const f53 = new PrismaExecAmbiguityDrillRepository(mockDb as never);
    const f54 = new PrismaCompNegotiationRoleplayRepository(mockDb as never);
    const f55 = new PrismaBlindPeerSwapMatchRepository(mockDb as never);

    await f51.list("tenant-a", 10);
    await f52.findById("tenant-a", "id-1");
    await f53.findByIdempotencyKey("tenant-a", "idem-1");
    await f54.softDelete("tenant-a", "id-1");
    await f55.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-55",
      payloadHash: "abc",
      status: "MATCHED",
      blindAlias: "peer-1234567890ab",
      levelBand: "L5",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodTakeHomeRepoReview.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodStoryAntiRepetitionGuard.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodExecAmbiguityDrill.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodCompNegotiationRoleplay.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodBlindPeerSwapMatch.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodTakeHomeRepoReview: delegate };
    const repo = new PrismaTakeHomeRepoReviewRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "DEFENSE_READY",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
