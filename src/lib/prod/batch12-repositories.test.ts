import { describe, expect, it, vi } from "vitest";

import {
  PrismaDomainCaseStudySimRepository,
  PrismaJargonTranslatorDrillRepository,
  PrismaPreCallGroundingSessionRepository,
  PrismaProjectKnowledgeGraphRepository,
  PrismaWeakSpotScheduleRepository,
} from "@/lib/prod/batch12-repositories";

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

describe("Batch 12 live Prisma repositories (R06-F56 to R06-F60)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodWeakSpotSchedule: makeDelegate(),
      prodDomainCaseStudySim: makeDelegate(),
      prodPreCallGroundingSession: makeDelegate(),
      prodProjectKnowledgeGraph: makeDelegate(),
      prodJargonTranslatorDrill: makeDelegate(),
    };

    const f56 = new PrismaWeakSpotScheduleRepository(mockDb as never);
    const f57 = new PrismaDomainCaseStudySimRepository(mockDb as never);
    const f58 = new PrismaPreCallGroundingSessionRepository(mockDb as never);
    const f59 = new PrismaProjectKnowledgeGraphRepository(mockDb as never);
    const f60 = new PrismaJargonTranslatorDrillRepository(mockDb as never);

    await f56.list("tenant-a", 10);
    await f57.findById("tenant-a", "id-1");
    await f58.findByIdempotencyKey("tenant-a", "idem-1");
    await f59.softDelete("tenant-a", "id-1");
    await f60.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-60",
      payloadHash: "abc",
      status: "SCORED",
      audiencePersona: "EXECUTIVE",
      clarityScore1To5: 4,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodWeakSpotSchedule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodDomainCaseStudySim.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodPreCallGroundingSession.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodProjectKnowledgeGraph.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodJargonTranslatorDrill.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodProjectKnowledgeGraph: delegate };
    const repo = new PrismaProjectKnowledgeGraphRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "VERIFIED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
