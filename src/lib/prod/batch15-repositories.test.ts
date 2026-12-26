import { describe, expect, it, vi } from "vitest";

import {
  PrismaAsyncVideoBoothRepository,
  PrismaCareerPivotReframeRepository,
  PrismaCohortPrepPackRepository,
  PrismaConsentQuickCardRepository,
  PrismaE2eeInterviewVaultRepository,
} from "@/lib/prod/batch15-repositories";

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

describe("Batch 15 live Prisma repositories (R06-F71 to R06-F75)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodCareerPivotReframe: makeDelegate(),
      prodConsentQuickCard: makeDelegate(),
      prodAsyncVideoBooth: makeDelegate(),
      prodE2eeInterviewVault: makeDelegate(),
      prodCohortPrepPack: makeDelegate(),
    };

    const f71 = new PrismaCareerPivotReframeRepository(mockDb as never);
    const f72 = new PrismaConsentQuickCardRepository(mockDb as never);
    const f73 = new PrismaAsyncVideoBoothRepository(mockDb as never);
    const f74 = new PrismaE2eeInterviewVaultRepository(mockDb as never);
    const f75 = new PrismaCohortPrepPackRepository(mockDb as never);

    await f71.list("tenant-a", 10);
    await f72.findById("tenant-a", "id-1");
    await f73.findByIdempotencyKey("tenant-a", "idem-1");
    await f74.softDelete("tenant-a", "id-1");
    await f75.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-75",
      payloadHash: "abc",
      status: "IMPORTED",
      packSignatureValid: true,
      adminReadBlocked: true,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodCareerPivotReframe.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodConsentQuickCard.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodAsyncVideoBooth.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodE2eeInterviewVault.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "SHREDDED", cryptoShredded: true }),
      }),
    );
    expect(mockDb.prodCohortPrepPack.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodE2eeInterviewVault: delegate };
    const repo = new PrismaE2eeInterviewVaultRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "SHREDDED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
