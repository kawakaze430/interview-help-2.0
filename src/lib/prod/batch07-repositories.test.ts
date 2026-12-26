import { describe, expect, it, vi } from "vitest";

import {
  PrismaAutonomousAgentRunRepository,
  PrismaDeploymentReleaseMetaRepository,
  PrismaI18nOverrideBundleRepository,
  PrismaInstalledExtensionRepository,
  PrismaMobileSyncCursorRepository,
} from "@/lib/prod/batch07-repositories";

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

describe("Batch 7 live Prisma repositories (R06-F31 to R06-F35)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodDeploymentReleaseMeta: makeDelegate(),
      prodInstalledExtension: makeDelegate(),
      prodI18nOverrideBundle: makeDelegate(),
      prodMobileSyncCursor: makeDelegate(),
      prodAutonomousAgentRun: makeDelegate(),
    };

    const f31 = new PrismaDeploymentReleaseMetaRepository(mockDb as never);
    const f32 = new PrismaInstalledExtensionRepository(mockDb as never);
    const f33 = new PrismaI18nOverrideBundleRepository(mockDb as never);
    const f34 = new PrismaMobileSyncCursorRepository(mockDb as never);
    const f35 = new PrismaAutonomousAgentRunRepository(mockDb as never);

    await f31.list("tenant-a", 10);
    await f32.findById("tenant-a", "id-1");
    await f33.findByIdempotencyKey("tenant-a", "idem-1");
    await f34.softDelete("tenant-a", "id-1");
    await f35.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-35",
      payloadHash: "abc",
      status: "EXECUTED",
      agentProfile: "career-optimizer-v2",
      stepBudget: 6,
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodDeploymentReleaseMeta.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodInstalledExtension.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodI18nOverrideBundle.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodMobileSyncCursor.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodAutonomousAgentRun.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodInstalledExtension: delegate };
    const repo = new PrismaInstalledExtensionRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "SUSPENDED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
