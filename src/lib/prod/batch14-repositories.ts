import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface EyeContactFramingCheckRow extends ProdStateRow {
  readonly eyeContactScorePct: number;
  readonly uploadedVideoBytes: number;
}

export interface AdaptivePrepPlanRow extends ProdStateRow {
  readonly horizonDays: number;
  readonly scheduledDaysCount: number;
}

export interface ReferenceBriefPackRow extends ProdStateRow {
  readonly referenceCount: number;
  readonly talkingPointsCount: number;
}

export interface RejectionAutopsyRow extends ProdStateRow {
  readonly linkedGapsCount: number;
  readonly recoveryDrillsCount: number;
}

export interface BilingualSwitchDrillRow extends ProdStateRow {
  readonly primaryLocale: string;
  readonly secondaryLocale: string;
  readonly switchLatencyMs: number;
}

/** R06-F66 live Prisma repository */
export class PrismaEyeContactFramingCheckRepository
  implements
    FeatureStateRepository<
      EyeContactFramingCheckRow,
      { readonly eyeContactScorePct: number; readonly uploadedVideoBytes: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EyeContactFramingCheckRow | null> {
    return this.db.prodEyeContactFramingCheck.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<EyeContactFramingCheckRow | null> {
    return this.db.prodEyeContactFramingCheck.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<EyeContactFramingCheckRow[]> {
    return this.db.prodEyeContactFramingCheck.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly eyeContactScorePct: number;
      readonly uploadedVideoBytes: number;
    },
  ): Promise<EyeContactFramingCheckRow> {
    return this.db.prodEyeContactFramingCheck.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        eyeContactScorePct: input.eyeContactScorePct,
        uploadedVideoBytes: input.uploadedVideoBytes,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly eyeContactScorePct?: number;
      readonly uploadedVideoBytes?: number;
    },
  ): Promise<EyeContactFramingCheckRow | null> {
    const res = await this.db.prodEyeContactFramingCheck.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.eyeContactScorePct !== undefined
          ? { eyeContactScorePct: input.eyeContactScorePct }
          : {}),
        ...(input.uploadedVideoBytes !== undefined
          ? { uploadedVideoBytes: input.uploadedVideoBytes }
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
    const res = await this.db.prodEyeContactFramingCheck.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F67 live Prisma repository */
export class PrismaAdaptivePrepPlanRepository
  implements
    FeatureStateRepository<
      AdaptivePrepPlanRow,
      { readonly horizonDays: number; readonly scheduledDaysCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AdaptivePrepPlanRow | null> {
    return this.db.prodAdaptivePrepPlan.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AdaptivePrepPlanRow | null> {
    return this.db.prodAdaptivePrepPlan.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AdaptivePrepPlanRow[]> {
    return this.db.prodAdaptivePrepPlan.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly horizonDays: number; readonly scheduledDaysCount: number },
  ): Promise<AdaptivePrepPlanRow> {
    return this.db.prodAdaptivePrepPlan.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        horizonDays: input.horizonDays,
        scheduledDaysCount: input.scheduledDaysCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly horizonDays?: number; readonly scheduledDaysCount?: number },
  ): Promise<AdaptivePrepPlanRow | null> {
    const res = await this.db.prodAdaptivePrepPlan.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.horizonDays !== undefined ? { horizonDays: input.horizonDays } : {}),
        ...(input.scheduledDaysCount !== undefined
          ? { scheduledDaysCount: input.scheduledDaysCount }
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
    const res = await this.db.prodAdaptivePrepPlan.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F68 live Prisma repository */
export class PrismaReferenceBriefPackRepository
  implements
    FeatureStateRepository<
      ReferenceBriefPackRow,
      { readonly referenceCount: number; readonly talkingPointsCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReferenceBriefPackRow | null> {
    return this.db.prodReferenceBriefPack.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ReferenceBriefPackRow | null> {
    return this.db.prodReferenceBriefPack.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ReferenceBriefPackRow[]> {
    return this.db.prodReferenceBriefPack.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly referenceCount: number; readonly talkingPointsCount: number },
  ): Promise<ReferenceBriefPackRow> {
    return this.db.prodReferenceBriefPack.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        referenceCount: input.referenceCount,
        talkingPointsCount: input.talkingPointsCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly referenceCount?: number;
      readonly talkingPointsCount?: number;
    },
  ): Promise<ReferenceBriefPackRow | null> {
    const res = await this.db.prodReferenceBriefPack.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.referenceCount !== undefined ? { referenceCount: input.referenceCount } : {}),
        ...(input.talkingPointsCount !== undefined
          ? { talkingPointsCount: input.talkingPointsCount }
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
    const res = await this.db.prodReferenceBriefPack.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F69 live Prisma repository */
export class PrismaRejectionAutopsyRepository
  implements
    FeatureStateRepository<
      RejectionAutopsyRow,
      { readonly linkedGapsCount: number; readonly recoveryDrillsCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<RejectionAutopsyRow | null> {
    return this.db.prodRejectionAutopsy.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<RejectionAutopsyRow | null> {
    return this.db.prodRejectionAutopsy.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<RejectionAutopsyRow[]> {
    return this.db.prodRejectionAutopsy.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly linkedGapsCount: number;
      readonly recoveryDrillsCount: number;
    },
  ): Promise<RejectionAutopsyRow> {
    return this.db.prodRejectionAutopsy.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        linkedGapsCount: input.linkedGapsCount,
        recoveryDrillsCount: input.recoveryDrillsCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly linkedGapsCount?: number;
      readonly recoveryDrillsCount?: number;
    },
  ): Promise<RejectionAutopsyRow | null> {
    const res = await this.db.prodRejectionAutopsy.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.linkedGapsCount !== undefined ? { linkedGapsCount: input.linkedGapsCount } : {}),
        ...(input.recoveryDrillsCount !== undefined
          ? { recoveryDrillsCount: input.recoveryDrillsCount }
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
    const res = await this.db.prodRejectionAutopsy.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F70 live Prisma repository */
export class PrismaBilingualSwitchDrillRepository
  implements
    FeatureStateRepository<
      BilingualSwitchDrillRow,
      {
        readonly primaryLocale: string;
        readonly secondaryLocale: string;
        readonly switchLatencyMs: number;
      }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<BilingualSwitchDrillRow | null> {
    return this.db.prodBilingualSwitchDrill.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<BilingualSwitchDrillRow | null> {
    return this.db.prodBilingualSwitchDrill.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<BilingualSwitchDrillRow[]> {
    return this.db.prodBilingualSwitchDrill.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly primaryLocale: string;
      readonly secondaryLocale: string;
      readonly switchLatencyMs: number;
    },
  ): Promise<BilingualSwitchDrillRow> {
    return this.db.prodBilingualSwitchDrill.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        primaryLocale: input.primaryLocale,
        secondaryLocale: input.secondaryLocale,
        switchLatencyMs: input.switchLatencyMs,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly primaryLocale?: string;
      readonly secondaryLocale?: string;
      readonly switchLatencyMs?: number;
    },
  ): Promise<BilingualSwitchDrillRow | null> {
    const res = await this.db.prodBilingualSwitchDrill.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.primaryLocale !== undefined ? { primaryLocale: input.primaryLocale } : {}),
        ...(input.secondaryLocale !== undefined ? { secondaryLocale: input.secondaryLocale } : {}),
        ...(input.switchLatencyMs !== undefined ? { switchLatencyMs: input.switchLatencyMs } : {}),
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
    const res = await this.db.prodBilingualSwitchDrill.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
