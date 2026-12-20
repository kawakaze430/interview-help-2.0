import { describe, expect, it, vi } from "vitest";

import {
  PrismaAudioMediaSessionRepository,
  PrismaCommsDeliveryLogRepository,
  PrismaEnterpriseScimSyncRepository,
  PrismaGraphSyncEntityRepository,
  PrismaOcrExtractionJobRepository,
} from "@/lib/prod/batch06-repositories";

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

describe("Batch 6 live Prisma repositories (R06-F26 to R06-F30)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodCommsDeliveryLog: makeDelegate(),
      prodEnterpriseScimSync: makeDelegate(),
      prodGraphSyncEntity: makeDelegate(),
      prodAudioMediaSession: makeDelegate(),
      prodOcrExtractionJob: makeDelegate(),
    };

    const f26 = new PrismaCommsDeliveryLogRepository(mockDb as never);
    const f27 = new PrismaEnterpriseScimSyncRepository(mockDb as never);
    const f28 = new PrismaGraphSyncEntityRepository(mockDb as never);
    const f29 = new PrismaAudioMediaSessionRepository(mockDb as never);
    const f30 = new PrismaOcrExtractionJobRepository(mockDb as never);

    await f26.list("tenant-a", 10);
    await f27.findById("tenant-a", "id-1");
    await f28.findByIdempotencyKey("tenant-a", "idem-1");
    await f29.softDelete("tenant-a", "id-1");
    await f30.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-30",
      payloadHash: "abc",
      status: "EXTRACTED",
      ocrEngine: "tesseract",
      pageCount: 2,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodCommsDeliveryLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodEnterpriseScimSync.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodGraphSyncEntity.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodAudioMediaSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodOcrExtractionJob.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodCommsDeliveryLog: delegate };
    const repo = new PrismaCommsDeliveryLogRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 42,
      status: "DELIVERED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
