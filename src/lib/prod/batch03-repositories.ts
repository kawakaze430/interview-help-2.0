import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface TelemetrySloRow extends ProdStateRow {
  readonly serviceName: string;
  readonly retainedTraceCount: number;
}

export interface McpToolInvocationRow extends ProdStateRow {
  readonly toolName: string;
  readonly approvalStatus: string;
}

export interface CloudEventOutboxRow extends ProdStateRow {
  readonly eventType: string;
  readonly dispatchAttempt: number;
}

export interface SearchSyncCheckpointRow extends ProdStateRow {
  readonly indexName: string;
  readonly fusedHitCount: number;
}

export interface CiQualitySnapshotRow extends ProdStateRow {
  readonly pipelineId: string;
  readonly driftCount: number;
}

/** R06-F11 live Prisma repository */
export class PrismaTelemetrySloRepository
  implements
    FeatureStateRepository<
      TelemetrySloRow,
      { readonly serviceName: string; readonly retainedTraceCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<TelemetrySloRow | null> {
    return this.db.prodTelemetrySloWindow.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<TelemetrySloRow | null> {
    return this.db.prodTelemetrySloWindow.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<TelemetrySloRow[]> {
    return this.db.prodTelemetrySloWindow.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly serviceName: string; readonly retainedTraceCount: number },
  ): Promise<TelemetrySloRow> {
    return this.db.prodTelemetrySloWindow.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        serviceName: input.serviceName,
        retainedTraceCount: input.retainedTraceCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly serviceName?: string; readonly retainedTraceCount?: number },
  ): Promise<TelemetrySloRow | null> {
    const res = await this.db.prodTelemetrySloWindow.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.serviceName !== undefined ? { serviceName: input.serviceName } : {}),
        ...(input.retainedTraceCount !== undefined
          ? { retainedTraceCount: input.retainedTraceCount }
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
    const res = await this.db.prodTelemetrySloWindow.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F12 live Prisma repository */
export class PrismaMcpToolInvocationRepository
  implements
    FeatureStateRepository<
      McpToolInvocationRow,
      { readonly toolName: string; readonly approvalStatus: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<McpToolInvocationRow | null> {
    return this.db.prodMcpToolInvocation.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<McpToolInvocationRow | null> {
    return this.db.prodMcpToolInvocation.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<McpToolInvocationRow[]> {
    return this.db.prodMcpToolInvocation.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly toolName: string; readonly approvalStatus: string },
  ): Promise<McpToolInvocationRow> {
    return this.db.prodMcpToolInvocation.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        toolName: input.toolName,
        approvalStatus: input.approvalStatus,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly toolName?: string; readonly approvalStatus?: string },
  ): Promise<McpToolInvocationRow | null> {
    const res = await this.db.prodMcpToolInvocation.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
        ...(input.approvalStatus !== undefined ? { approvalStatus: input.approvalStatus } : {}),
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
    const res = await this.db.prodMcpToolInvocation.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F13 live Prisma repository */
export class PrismaCloudEventOutboxRepository
  implements
    FeatureStateRepository<
      CloudEventOutboxRow,
      { readonly eventType: string; readonly dispatchAttempt: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CloudEventOutboxRow | null> {
    return this.db.prodCloudEventOutbox.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CloudEventOutboxRow | null> {
    return this.db.prodCloudEventOutbox.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CloudEventOutboxRow[]> {
    return this.db.prodCloudEventOutbox.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly eventType: string; readonly dispatchAttempt: number },
  ): Promise<CloudEventOutboxRow> {
    return this.db.prodCloudEventOutbox.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        eventType: input.eventType,
        dispatchAttempt: input.dispatchAttempt,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly eventType?: string; readonly dispatchAttempt?: number },
  ): Promise<CloudEventOutboxRow | null> {
    const res = await this.db.prodCloudEventOutbox.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.eventType !== undefined ? { eventType: input.eventType } : {}),
        ...(input.dispatchAttempt !== undefined ? { dispatchAttempt: input.dispatchAttempt } : {}),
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
    const res = await this.db.prodCloudEventOutbox.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F14 live Prisma repository */
export class PrismaSearchSyncCheckpointRepository
  implements
    FeatureStateRepository<
      SearchSyncCheckpointRow,
      { readonly indexName: string; readonly fusedHitCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<SearchSyncCheckpointRow | null> {
    return this.db.prodSearchSyncCheckpoint.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<SearchSyncCheckpointRow | null> {
    return this.db.prodSearchSyncCheckpoint.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<SearchSyncCheckpointRow[]> {
    return this.db.prodSearchSyncCheckpoint.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly indexName: string; readonly fusedHitCount: number },
  ): Promise<SearchSyncCheckpointRow> {
    return this.db.prodSearchSyncCheckpoint.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        indexName: input.indexName,
        fusedHitCount: input.fusedHitCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly indexName?: string; readonly fusedHitCount?: number },
  ): Promise<SearchSyncCheckpointRow | null> {
    const res = await this.db.prodSearchSyncCheckpoint.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.indexName !== undefined ? { indexName: input.indexName } : {}),
        ...(input.fusedHitCount !== undefined ? { fusedHitCount: input.fusedHitCount } : {}),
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
    const res = await this.db.prodSearchSyncCheckpoint.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F15 live Prisma repository */
export class PrismaCiQualitySnapshotRepository
  implements
    FeatureStateRepository<
      CiQualitySnapshotRow,
      { readonly pipelineId: string; readonly driftCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CiQualitySnapshotRow | null> {
    return this.db.prodCiQualitySnapshot.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CiQualitySnapshotRow | null> {
    return this.db.prodCiQualitySnapshot.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CiQualitySnapshotRow[]> {
    return this.db.prodCiQualitySnapshot.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly pipelineId: string; readonly driftCount: number },
  ): Promise<CiQualitySnapshotRow> {
    return this.db.prodCiQualitySnapshot.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        pipelineId: input.pipelineId,
        driftCount: input.driftCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly pipelineId?: string; readonly driftCount?: number },
  ): Promise<CiQualitySnapshotRow | null> {
    const res = await this.db.prodCiQualitySnapshot.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.pipelineId !== undefined ? { pipelineId: input.pipelineId } : {}),
        ...(input.driftCount !== undefined ? { driftCount: input.driftCount } : {}),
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
    const res = await this.db.prodCiQualitySnapshot.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
