import { describe, expect, it, vi } from "vitest";

import {
  PrismaDesktopSyncStateRepository,
  PrismaEcosystemFederationLinkRepository,
  PrismaPlatformIntegrationBindingRepository,
  PrismaRegionalShardDirectoryRepository,
  PrismaWebWorkspaceSessionRepository,
} from "@/lib/prod/batch08-repositories";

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

describe("Batch 8 live Prisma repositories (R06-F36 to R06-F40)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodRegionalShardDirectory: makeDelegate(),
      prodEcosystemFederationLink: makeDelegate(),
      prodWebWorkspaceSession: makeDelegate(),
      prodDesktopSyncState: makeDelegate(),
      prodPlatformIntegrationBinding: makeDelegate(),
    };

    const f36 = new PrismaRegionalShardDirectoryRepository(mockDb as never);
    const f37 = new PrismaEcosystemFederationLinkRepository(mockDb as never);
    const f38 = new PrismaWebWorkspaceSessionRepository(mockDb as never);
    const f39 = new PrismaDesktopSyncStateRepository(mockDb as never);
    const f40 = new PrismaPlatformIntegrationBindingRepository(mockDb as never);

    await f36.list("tenant-a", 10);
    await f37.findById("tenant-a", "id-1");
    await f38.findByIdempotencyKey("tenant-a", "idem-1");
    await f39.softDelete("tenant-a", "id-1");
    await f40.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-40",
      payloadHash: "abc",
      status: "BOUND",
      platformId: "p7-vitatalent-health-cloud",
      bindingStatus: "ACTIVE",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodRegionalShardDirectory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodEcosystemFederationLink.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodWebWorkspaceSession.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodDesktopSyncState.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodPlatformIntegrationBinding.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodEcosystemFederationLink: delegate };
    const repo = new PrismaEcosystemFederationLinkRepository(mockDb as never);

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
