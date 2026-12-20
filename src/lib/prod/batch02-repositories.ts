import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface JobClipperRow extends ProdStateRow {
  readonly sourceDomain: string;
  readonly estimatedMemoryMb: number;
}

export interface FunnelAnalyticsRow extends ProdStateRow {
  readonly conversionRateBps: number;
  readonly scheduledTriggers: number;
}

export interface CoachReviewRow extends ProdStateRow {
  readonly abiVersion: string;
  readonly isolateQuotaMs: number;
}

export interface RebacIncidentRow extends ProdStateRow {
  readonly decision: string;
  readonly zedToken: string;
}

export interface AiRoutingTraceRow extends ProdStateRow {
  readonly selectedModel: string;
  readonly dlpRedactionsCount: number;
}

/** R06-F06 live Prisma repository */
export class PrismaJobClipperRepository
  implements
    FeatureStateRepository<
      JobClipperRow,
      { readonly sourceDomain: string; readonly estimatedMemoryMb: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<JobClipperRow | null> {
    return this.db.prodJobClipperQuery.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<JobClipperRow | null> {
    return this.db.prodJobClipperQuery.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<JobClipperRow[]> {
    return this.db.prodJobClipperQuery.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly sourceDomain: string; readonly estimatedMemoryMb: number },
  ): Promise<JobClipperRow> {
    return this.db.prodJobClipperQuery.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        sourceDomain: input.sourceDomain,
        estimatedMemoryMb: input.estimatedMemoryMb,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly sourceDomain?: string; readonly estimatedMemoryMb?: number },
  ): Promise<JobClipperRow | null> {
    const res = await this.db.prodJobClipperQuery.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.sourceDomain !== undefined ? { sourceDomain: input.sourceDomain } : {}),
        ...(input.estimatedMemoryMb !== undefined
          ? { estimatedMemoryMb: input.estimatedMemoryMb }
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
    const res = await this.db.prodJobClipperQuery.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F07 live Prisma repository */
export class PrismaFunnelAnalyticsRepository
  implements
    FeatureStateRepository<
      FunnelAnalyticsRow,
      { readonly conversionRateBps: number; readonly scheduledTriggers: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<FunnelAnalyticsRow | null> {
    return this.db.prodFunnelAnalyticsRun.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<FunnelAnalyticsRow | null> {
    return this.db.prodFunnelAnalyticsRun.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<FunnelAnalyticsRow[]> {
    return this.db.prodFunnelAnalyticsRun.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly conversionRateBps: number;
      readonly scheduledTriggers: number;
    },
  ): Promise<FunnelAnalyticsRow> {
    return this.db.prodFunnelAnalyticsRun.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        conversionRateBps: input.conversionRateBps,
        scheduledTriggers: input.scheduledTriggers,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly conversionRateBps?: number;
      readonly scheduledTriggers?: number;
    },
  ): Promise<FunnelAnalyticsRow | null> {
    const res = await this.db.prodFunnelAnalyticsRun.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.conversionRateBps !== undefined
          ? { conversionRateBps: input.conversionRateBps }
          : {}),
        ...(input.scheduledTriggers !== undefined
          ? { scheduledTriggers: input.scheduledTriggers }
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
    const res = await this.db.prodFunnelAnalyticsRun.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F08 live Prisma repository */
export class PrismaCoachReviewRepository
  implements
    FeatureStateRepository<
      CoachReviewRow,
      { readonly abiVersion: string; readonly isolateQuotaMs: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CoachReviewRow | null> {
    return this.db.prodCoachReviewSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CoachReviewRow | null> {
    return this.db.prodCoachReviewSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CoachReviewRow[]> {
    return this.db.prodCoachReviewSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly abiVersion: string; readonly isolateQuotaMs: number },
  ): Promise<CoachReviewRow> {
    return this.db.prodCoachReviewSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        abiVersion: input.abiVersion,
        isolateQuotaMs: input.isolateQuotaMs,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly abiVersion?: string; readonly isolateQuotaMs?: number },
  ): Promise<CoachReviewRow | null> {
    const res = await this.db.prodCoachReviewSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.abiVersion !== undefined ? { abiVersion: input.abiVersion } : {}),
        ...(input.isolateQuotaMs !== undefined ? { isolateQuotaMs: input.isolateQuotaMs } : {}),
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
    const res = await this.db.prodCoachReviewSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F09 live Prisma repository */
export class PrismaRebacIncidentRepository
  implements
    FeatureStateRepository<
      RebacIncidentRow,
      { readonly decision: string; readonly zedToken: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<RebacIncidentRow | null> {
    return this.db.prodRebacIncident.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<RebacIncidentRow | null> {
    return this.db.prodRebacIncident.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<RebacIncidentRow[]> {
    return this.db.prodRebacIncident.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly decision: string; readonly zedToken: string },
  ): Promise<RebacIncidentRow> {
    return this.db.prodRebacIncident.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        decision: input.decision,
        zedToken: input.zedToken,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly decision?: string; readonly zedToken?: string },
  ): Promise<RebacIncidentRow | null> {
    const res = await this.db.prodRebacIncident.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.decision !== undefined ? { decision: input.decision } : {}),
        ...(input.zedToken !== undefined ? { zedToken: input.zedToken } : {}),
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
    const res = await this.db.prodRebacIncident.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F10 live Prisma repository */
export class PrismaAiRoutingTraceRepository
  implements
    FeatureStateRepository<
      AiRoutingTraceRow,
      { readonly selectedModel: string; readonly dlpRedactionsCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<AiRoutingTraceRow | null> {
    return this.db.prodAiRoutingTrace.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AiRoutingTraceRow | null> {
    return this.db.prodAiRoutingTrace.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AiRoutingTraceRow[]> {
    return this.db.prodAiRoutingTrace.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly selectedModel: string;
      readonly dlpRedactionsCount: number;
    },
  ): Promise<AiRoutingTraceRow> {
    return this.db.prodAiRoutingTrace.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        selectedModel: input.selectedModel,
        dlpRedactionsCount: input.dlpRedactionsCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly selectedModel?: string;
      readonly dlpRedactionsCount?: number;
    },
  ): Promise<AiRoutingTraceRow | null> {
    const res = await this.db.prodAiRoutingTrace.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.selectedModel !== undefined ? { selectedModel: input.selectedModel } : {}),
        ...(input.dlpRedactionsCount !== undefined
          ? { dlpRedactionsCount: input.dlpRedactionsCount }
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
    const res = await this.db.prodAiRoutingTrace.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
