import { describe, expect, it, vi } from "vitest";

import {
  PrismaCodeThinkAloudSessionRepository,
  PrismaConsentDisclosureLogRepository,
  PrismaLoopNarrativeSessionRepository,
  PrismaPacingOverlaySessionRepository,
  PrismaWhiteboardDrillSessionRepository,
} from "@/lib/prod/batch09-repositories";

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

describe("Batch 9 live Prisma repositories (R06-F41 to R06-F45)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodPacingOverlaySession: makeDelegate(),
      prodWhiteboardDrillSession: makeDelegate(),
      prodCodeThinkAloudSession: makeDelegate(),
      prodConsentDisclosureLog: makeDelegate(),
      prodLoopNarrativeSession: makeDelegate(),
    };

    const f41 = new PrismaPacingOverlaySessionRepository(mockDb as never);
    const f42 = new PrismaWhiteboardDrillSessionRepository(mockDb as never);
    const f43 = new PrismaCodeThinkAloudSessionRepository(mockDb as never);
    const f44 = new PrismaConsentDisclosureLogRepository(mockDb as never);
    const f45 = new PrismaLoopNarrativeSessionRepository(mockDb as never);

    await f41.list("tenant-a", 10);
    await f42.findById("tenant-a", "id-1");
    await f43.findByIdempotencyKey("tenant-a", "idem-1");
    await f44.softDelete("tenant-a", "id-1");
    await f45.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-45",
      payloadHash: "abc",
      status: "THREADED",
      loopKey: "google-l5-onsite",
      duplicateWarningCnt: 1,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodPacingOverlaySession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodWhiteboardDrillSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodCodeThinkAloudSession.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodConsentDisclosureLog.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodLoopNarrativeSession.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodConsentDisclosureLog: delegate };
    const repo = new PrismaConsentDisclosureLogRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "REVOKED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
