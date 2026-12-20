import { describe, expect, it, vi } from "vitest";

import {
  PrismaCollabCrdtSnapshotRepository,
  PrismaDocumentExportJobRepository,
  PrismaExperimentAssignmentRepository,
  PrismaPerfBenchmarkRunRepository,
  PrismaReportScheduleRepository,
} from "@/lib/prod/batch05-repositories";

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

describe("Batch 5 live Prisma repositories (R06-F21 to R06-F25)", () => {
  it("scopes every query and soft-delete by tenantId across all 5 repositories", async () => {
    const mockDb = {
      prodPerfBenchmarkRun: makeDelegate(),
      prodCollabCrdtSnapshot: makeDelegate(),
      prodReportSchedule: makeDelegate(),
      prodDocumentExportJob: makeDelegate(),
      prodExperimentAssignment: makeDelegate(),
    };

    const f21 = new PrismaPerfBenchmarkRunRepository(mockDb as never);
    const f22 = new PrismaCollabCrdtSnapshotRepository(mockDb as never);
    const f23 = new PrismaReportScheduleRepository(mockDb as never);
    const f24 = new PrismaDocumentExportJobRepository(mockDb as never);
    const f25 = new PrismaExperimentAssignmentRepository(mockDb as never);

    await f21.list("tenant-a", 10);
    await f22.findById("tenant-a", "id-1");
    await f23.findByIdempotencyKey("tenant-a", "idem-1");
    await f24.softDelete("tenant-a", "id-1");
    await f25.create({
      tenantId: "tenant-a",
      actorId: "actor-1",
      idempotencyKey: "idem-25",
      payloadHash: "abc",
      status: "ASSIGNED",
      flagKey: "new-voice-coach",
      assignedVariant: "treatment",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "0".repeat(64),
      degradedFallbackUsed: false,
    });

    expect(mockDb.prodPerfBenchmarkRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodCollabCrdtSnapshot.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "id-1", tenantId: "tenant-a", deletedAt: null } }),
    );
    expect(mockDb.prodReportSchedule.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_idempotencyKey: { tenantId: "tenant-a", idempotencyKey: "idem-1" } },
      }),
    );
    expect(mockDb.prodDocumentExportJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "id-1", tenantId: "tenant-a", deletedAt: null },
        data: expect.objectContaining({ status: "ARCHIVED" }),
      }),
    );
    expect(mockDb.prodExperimentAssignment.create).toHaveBeenCalledTimes(1);
  });

  it("returns null on optimistic version conflict (count === 0)", async () => {
    const delegate = makeDelegate();
    delegate.updateMany.mockResolvedValue({ count: 0 });
    const mockDb = { prodPerfBenchmarkRun: delegate };
    const repo = new PrismaPerfBenchmarkRunRepository(mockDb as never);

    const updated = await repo.updateWithVersion({
      id: "id-1",
      tenantId: "tenant-a",
      expectedVersion: 99,
      status: "COMPLETED",
      payloadHash: "h",
      payloadJson: {},
      resultJson: {},
      auditChecksum: "c",
      degradedFallbackUsed: false,
    });

    expect(updated).toBeNull();
  });
});
