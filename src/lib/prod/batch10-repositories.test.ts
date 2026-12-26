import { describe, expect, it, vi } from "vitest";

import {
  PrismaAccentClaritySessionRepository,
  PrismaCompanyIntelDossierRepository,
  PrismaMultiPersonaPanelSessionRepository,
  PrismaPostInterviewMemoryDumpRepository,
  PrismaStressInterrupterSimRepository,
} from "@/lib/prod/batch10-repositories";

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

describe("Batch 10 live Prisma repositories (R06-F46 to R06-F50)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodCompanyIntelDossier: makeDelegate(),
      prodStressInterrupterSim: makeDelegate(),
      prodAccentClaritySession: makeDelegate(),
      prodMultiPersonaPanelSession: makeDelegate(),
      prodPostInterviewMemoryDump: makeDelegate(),
    };

    const f46 = new PrismaCompanyIntelDossierRepository(mockDb as never);
    const f47 = new PrismaStressInterrupterSimRepository(mockDb as never);
    const f48 = new PrismaAccentClaritySessionRepository(mockDb as never);
    const f49 = new PrismaMultiPersonaPanelSessionRepository(mockDb as never);
    const f50 = new PrismaPostInterviewMemoryDumpRepository(mockDb as never);

    await f46.list("tenant-a", 10);
    await f47.findById("tenant-a", "id-1");
    await f48.findByIdempotencyKey("tenant-a", "idem-1");
    await f49.softDelete("tenant-a", "id-1");
    await f50.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-50",
      payloadHash: "abc",
      status: "EXTRACTED",
      extractedQuestions: 3,
      identifiedGaps: 1,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodCompanyIntelDossier.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodStressInterrupterSim.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodAccentClaritySession.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodMultiPersonaPanelSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodPostInterviewMemoryDump.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodCompanyIntelDossier: delegate };
    const repo = new PrismaCompanyIntelDossierRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "STALE",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
