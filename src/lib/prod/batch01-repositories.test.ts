import { describe, expect, it, vi } from "vitest";

import {
  PrismaAtsFitScorerRepository,
  PrismaCompanyDossierRepository,
  PrismaGmailStageSyncRepository,
  PrismaOfferModelerRepository,
  PrismaResumeTailoringRepository,
  PrismaUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";

function createMockDelegate() {
  return {
    findUnique: vi.fn().mockResolvedValue(null),
    findFirst: vi.fn().mockResolvedValue({ id: "rec-1", tenantId: "tenant-1", version: 2 }),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({ id: "rec-1", tenantId: "tenant-1", version: 1 }),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    aggregate: vi.fn().mockResolvedValue({ _sum: { unitsConsumed: 15 } }),
  };
}

describe("Batch 1 live Prisma repository adapters", () => {
  it("scopes PrismaResumeTailoringRepository queries strictly by tenantId, version, and deletedAt: null", async () => {
    const delegate = createMockDelegate();
    const db = { prodResumeTailoringRun: delegate } as unknown as ConstructorParameters<
      typeof PrismaResumeTailoringRepository
    >[0];
    const repo = new PrismaResumeTailoringRepository(db);

    await repo.findById("tenant-1", "rec-1");
    expect(delegate.findFirst).toHaveBeenCalledWith({
      where: { id: "rec-1", tenantId: "tenant-1", deletedAt: null },
    });

    await repo.updateWithVersion({
      tenantId: "tenant-1",
      id: "rec-1",
      expectedVersion: 1,
      status: "COMPLETED",
      payloadHash: "abc",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "def",
      degradedFallbackUsed: false,
    });
    expect(delegate.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "rec-1", tenantId: "tenant-1", version: 1, deletedAt: null },
      }),
    );

    const deleted = await repo.softDelete("tenant-1", "rec-1");
    expect(deleted).toBe(true);
    expect(delegate.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "rec-1", tenantId: "tenant-1", deletedAt: null },
      }),
    );
  });

  it("wires F02, F03, F04, F05 and immutable ProdUsageLedger directly to Prisma delegates", async () => {
    const d2 = createMockDelegate();
    const d3 = createMockDelegate();
    const d4 = createMockDelegate();
    const d5 = createMockDelegate();
    const dUsage = createMockDelegate();

    const db = {
      prodAtsFitScoreRun: d2,
      prodGmailStageSync: d3,
      prodOfferModelRun: d4,
      prodCompanyDossier: d5,
      prodUsageLedger: dUsage,
    } as unknown as ConstructorParameters<typeof PrismaUsageLedgerRepository>[0];

    await new PrismaAtsFitScorerRepository(db).list("tenant-1", 10);
    expect(d2.findMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: 10,
    });

    await new PrismaGmailStageSyncRepository(db).findById("tenant-1", "g1");
    expect(d3.findFirst).toHaveBeenCalledWith({
      where: { id: "g1", tenantId: "tenant-1", deletedAt: null },
    });

    await new PrismaOfferModelerRepository(db).softDelete("tenant-1", "o1");
    expect(d4.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "o1", tenantId: "tenant-1", deletedAt: null } }),
    );

    await new PrismaCompanyDossierRepository(db).findByIdempotencyKey("tenant-1", "k1");
    expect(d5.findUnique).toHaveBeenCalledWith({
      where: { tenantId_idempotencyKey: { tenantId: "tenant-1", idempotencyKey: "k1" } },
    });

    const ledger = new PrismaUsageLedgerRepository(db);
    await ledger.recordUsage({
      tenantId: "tenant-1",
      featureCode: "R06-F01",
      resourceId: "rec-1",
      actorId: "actor-1",
      unitsConsumed: 5,
    });
    expect(dUsage.create).toHaveBeenCalled();
    expect(await ledger.sumUsage("tenant-1", "R06-F01")).toBe(15);
  });
});
