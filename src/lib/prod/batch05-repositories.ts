import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface PerfBenchmarkRunRow extends ProdStateRow {
  readonly cacheNamespace: string;
  readonly latencyReductionPct: number;
}

export interface CollabCrdtSnapshotRow extends ProdStateRow {
  readonly documentId: string;
  readonly lamportClock: number;
}

export interface ReportScheduleRow extends ProdStateRow {
  readonly dashboardId: string;
  readonly tokenTtlSeconds: number;
}

export interface DocumentExportJobRow extends ProdStateRow {
  readonly templateKey: string;
  readonly pageCount: number;
}

export interface ExperimentAssignmentRow extends ProdStateRow {
  readonly flagKey: string;
  readonly assignedVariant: string;
}

/** R06-F21 live Prisma repository */
export class PrismaPerfBenchmarkRunRepository
  implements
    FeatureStateRepository<
      PerfBenchmarkRunRow,
      { readonly cacheNamespace: string; readonly latencyReductionPct: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PerfBenchmarkRunRow | null> {
    return this.db.prodPerfBenchmarkRun.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<PerfBenchmarkRunRow | null> {
    return this.db.prodPerfBenchmarkRun.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<PerfBenchmarkRunRow[]> {
    return this.db.prodPerfBenchmarkRun.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly cacheNamespace: string;
      readonly latencyReductionPct: number;
    },
  ): Promise<PerfBenchmarkRunRow> {
    return this.db.prodPerfBenchmarkRun.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        cacheNamespace: input.cacheNamespace,
        latencyReductionPct: input.latencyReductionPct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly cacheNamespace?: string;
      readonly latencyReductionPct?: number;
    },
  ): Promise<PerfBenchmarkRunRow | null> {
    const res = await this.db.prodPerfBenchmarkRun.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.cacheNamespace !== undefined ? { cacheNamespace: input.cacheNamespace } : {}),
        ...(input.latencyReductionPct !== undefined
          ? { latencyReductionPct: input.latencyReductionPct }
          : {}),
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodPerfBenchmarkRun.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F22 live Prisma repository */
export class PrismaCollabCrdtSnapshotRepository
  implements
    FeatureStateRepository<
      CollabCrdtSnapshotRow,
      { readonly documentId: string; readonly lamportClock: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CollabCrdtSnapshotRow | null> {
    return this.db.prodCollabCrdtSnapshot.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CollabCrdtSnapshotRow | null> {
    return this.db.prodCollabCrdtSnapshot.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CollabCrdtSnapshotRow[]> {
    return this.db.prodCollabCrdtSnapshot.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly documentId: string; readonly lamportClock: number },
  ): Promise<CollabCrdtSnapshotRow> {
    return this.db.prodCollabCrdtSnapshot.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        documentId: input.documentId,
        lamportClock: input.lamportClock,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly documentId?: string; readonly lamportClock?: number },
  ): Promise<CollabCrdtSnapshotRow | null> {
    const res = await this.db.prodCollabCrdtSnapshot.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
        ...(input.lamportClock !== undefined ? { lamportClock: input.lamportClock } : {}),
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodCollabCrdtSnapshot.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F23 live Prisma repository */
export class PrismaReportScheduleRepository
  implements
    FeatureStateRepository<
      ReportScheduleRow,
      { readonly dashboardId: string; readonly tokenTtlSeconds: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReportScheduleRow | null> {
    return this.db.prodReportSchedule.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ReportScheduleRow | null> {
    return this.db.prodReportSchedule.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ReportScheduleRow[]> {
    return this.db.prodReportSchedule.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly dashboardId: string; readonly tokenTtlSeconds: number },
  ): Promise<ReportScheduleRow> {
    return this.db.prodReportSchedule.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        dashboardId: input.dashboardId,
        tokenTtlSeconds: input.tokenTtlSeconds,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly dashboardId?: string; readonly tokenTtlSeconds?: number },
  ): Promise<ReportScheduleRow | null> {
    const res = await this.db.prodReportSchedule.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.dashboardId !== undefined ? { dashboardId: input.dashboardId } : {}),
        ...(input.tokenTtlSeconds !== undefined
          ? { tokenTtlSeconds: input.tokenTtlSeconds }
          : {}),
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodReportSchedule.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F24 live Prisma repository */
export class PrismaDocumentExportJobRepository
  implements
    FeatureStateRepository<
      DocumentExportJobRow,
      { readonly templateKey: string; readonly pageCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<DocumentExportJobRow | null> {
    return this.db.prodDocumentExportJob.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<DocumentExportJobRow | null> {
    return this.db.prodDocumentExportJob.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<DocumentExportJobRow[]> {
    return this.db.prodDocumentExportJob.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly templateKey: string; readonly pageCount: number },
  ): Promise<DocumentExportJobRow> {
    return this.db.prodDocumentExportJob.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        templateKey: input.templateKey,
        pageCount: input.pageCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly templateKey?: string; readonly pageCount?: number },
  ): Promise<DocumentExportJobRow | null> {
    const res = await this.db.prodDocumentExportJob.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.templateKey !== undefined ? { templateKey: input.templateKey } : {}),
        ...(input.pageCount !== undefined ? { pageCount: input.pageCount } : {}),
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodDocumentExportJob.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F25 live Prisma repository */
export class PrismaExperimentAssignmentRepository
  implements
    FeatureStateRepository<
      ExperimentAssignmentRow,
      { readonly flagKey: string; readonly assignedVariant: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ExperimentAssignmentRow | null> {
    return this.db.prodExperimentAssignment.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ExperimentAssignmentRow | null> {
    return this.db.prodExperimentAssignment.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ExperimentAssignmentRow[]> {
    return this.db.prodExperimentAssignment.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly flagKey: string; readonly assignedVariant: string },
  ): Promise<ExperimentAssignmentRow> {
    return this.db.prodExperimentAssignment.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        flagKey: input.flagKey,
        assignedVariant: input.assignedVariant,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly flagKey?: string; readonly assignedVariant?: string },
  ): Promise<ExperimentAssignmentRow | null> {
    const res = await this.db.prodExperimentAssignment.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.flagKey !== undefined ? { flagKey: input.flagKey } : {}),
        ...(input.assignedVariant !== undefined
          ? { assignedVariant: input.assignedVariant }
          : {}),
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodExperimentAssignment.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
