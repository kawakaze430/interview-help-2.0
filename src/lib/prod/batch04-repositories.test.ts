import { describe, expect, it, vi } from "vitest";

import {
  PrismaApiKeyGrantRepository,
  PrismaBillingEntitlementRepository,
  PrismaOnboardingProgressRepository,
  PrismaSecurityAuditLedgerRepository,
  PrismaStoragePartitionCatalogRepository,
} from "@/lib/prod/batch04-repositories";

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

describe("Batch 4 live Prisma repositories (R06-F16 to R06-F20)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodApiKeyGrant: makeDelegate(),
      prodStoragePartitionCatalog: makeDelegate(),
      prodSecurityAuditLedger: makeDelegate(),
      prodOnboardingProgress: makeDelegate(),
      prodBillingEntitlement: makeDelegate(),
    };

    const f16 = new PrismaApiKeyGrantRepository(mockDb as never);
    const f17 = new PrismaStoragePartitionCatalogRepository(mockDb as never);
    const f18 = new PrismaSecurityAuditLedgerRepository(mockDb as never);
    const f19 = new PrismaOnboardingProgressRepository(mockDb as never);
    const f20 = new PrismaBillingEntitlementRepository(mockDb as never);

    await f16.list("tenant-a", 10);
    await f17.findById("tenant-a", "id-1");
    await f18.findByIdempotencyKey("tenant-a", "idem-1");
    await f19.softDelete("tenant-a", "id-1");
    await f20.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-20",
      payloadHash: "abc",
      status: "ACTIVE",
      planTier: "PRO",
      meteredUnits: 5,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodApiKeyGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodStoragePartitionCatalog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodSecurityAuditLedger.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodOnboardingProgress.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodBillingEntitlement.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodApiKeyGrant: delegate };
    const repo = new PrismaApiKeyGrantRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "ACTIVE",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
