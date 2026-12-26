import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface OfflineCommuteDrillRow extends ProdStateRow {
  readonly durationMin: number;
  readonly queuedPromptsCount: number;
}

export interface ThankYouFollowUpDraftRow extends ProdStateRow {
  readonly clicheCount: number;
  readonly lineCount: number;
}

export interface CodeGrillSessionRow extends ProdStateRow {
  readonly repoName: string;
  readonly questionCount: number;
}

export interface PipelineLeveragePlanRow extends ProdStateRow {
  readonly activeLoopsCount: number;
  readonly collisionCount: number;
}

export interface BehavioralRedFlagAuditRow extends ProdStateRow {
  readonly flaggedCount: number;
  readonly iToWeRatioPct: number;
}

/** R06-F61 live Prisma repository */
export class PrismaOfflineCommuteDrillRepository
  implements
    FeatureStateRepository<
      OfflineCommuteDrillRow,
      { readonly durationMin: number; readonly queuedPromptsCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OfflineCommuteDrillRow | null> {
    return this.db.prodOfflineCommuteDrill.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<OfflineCommuteDrillRow | null> {
    return this.db.prodOfflineCommuteDrill.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<OfflineCommuteDrillRow[]> {
    return this.db.prodOfflineCommuteDrill.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly durationMin: number; readonly queuedPromptsCount: number },
  ): Promise<OfflineCommuteDrillRow> {
    return this.db.prodOfflineCommuteDrill.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        durationMin: input.durationMin,
        queuedPromptsCount: input.queuedPromptsCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly durationMin?: number; readonly queuedPromptsCount?: number },
  ): Promise<OfflineCommuteDrillRow | null> {
    const res = await this.db.prodOfflineCommuteDrill.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.durationMin !== undefined ? { durationMin: input.durationMin } : {}),
        ...(input.queuedPromptsCount !== undefined
          ? { queuedPromptsCount: input.queuedPromptsCount }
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
    const res = await this.db.prodOfflineCommuteDrill.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F62 live Prisma repository */
export class PrismaThankYouFollowUpDraftRepository
  implements
    FeatureStateRepository<
      ThankYouFollowUpDraftRow,
      { readonly clicheCount: number; readonly lineCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ThankYouFollowUpDraftRow | null> {
    return this.db.prodThankYouFollowUpDraft.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ThankYouFollowUpDraftRow | null> {
    return this.db.prodThankYouFollowUpDraft.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ThankYouFollowUpDraftRow[]> {
    return this.db.prodThankYouFollowUpDraft.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly clicheCount: number; readonly lineCount: number },
  ): Promise<ThankYouFollowUpDraftRow> {
    return this.db.prodThankYouFollowUpDraft.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        clicheCount: input.clicheCount,
        lineCount: input.lineCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly clicheCount?: number; readonly lineCount?: number },
  ): Promise<ThankYouFollowUpDraftRow | null> {
    const res = await this.db.prodThankYouFollowUpDraft.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.clicheCount !== undefined ? { clicheCount: input.clicheCount } : {}),
        ...(input.lineCount !== undefined ? { lineCount: input.lineCount } : {}),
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
    const res = await this.db.prodThankYouFollowUpDraft.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F63 live Prisma repository */
export class PrismaCodeGrillSessionRepository
  implements
    FeatureStateRepository<
      CodeGrillSessionRow,
      { readonly repoName: string; readonly questionCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CodeGrillSessionRow | null> {
    return this.db.prodCodeGrillSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CodeGrillSessionRow | null> {
    return this.db.prodCodeGrillSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CodeGrillSessionRow[]> {
    return this.db.prodCodeGrillSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly repoName: string; readonly questionCount: number },
  ): Promise<CodeGrillSessionRow> {
    return this.db.prodCodeGrillSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        repoName: input.repoName,
        questionCount: input.questionCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly repoName?: string; readonly questionCount?: number },
  ): Promise<CodeGrillSessionRow | null> {
    const res = await this.db.prodCodeGrillSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.repoName !== undefined ? { repoName: input.repoName } : {}),
        ...(input.questionCount !== undefined ? { questionCount: input.questionCount } : {}),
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
    const res = await this.db.prodCodeGrillSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F64 live Prisma repository */
export class PrismaPipelineLeveragePlanRepository
  implements
    FeatureStateRepository<
      PipelineLeveragePlanRow,
      { readonly activeLoopsCount: number; readonly collisionCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PipelineLeveragePlanRow | null> {
    return this.db.prodPipelineLeveragePlan.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<PipelineLeveragePlanRow | null> {
    return this.db.prodPipelineLeveragePlan.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<PipelineLeveragePlanRow[]> {
    return this.db.prodPipelineLeveragePlan.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly activeLoopsCount: number; readonly collisionCount: number },
  ): Promise<PipelineLeveragePlanRow> {
    return this.db.prodPipelineLeveragePlan.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        activeLoopsCount: input.activeLoopsCount,
        collisionCount: input.collisionCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly activeLoopsCount?: number; readonly collisionCount?: number },
  ): Promise<PipelineLeveragePlanRow | null> {
    const res = await this.db.prodPipelineLeveragePlan.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.activeLoopsCount !== undefined
          ? { activeLoopsCount: input.activeLoopsCount }
          : {}),
        ...(input.collisionCount !== undefined ? { collisionCount: input.collisionCount } : {}),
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
    const res = await this.db.prodPipelineLeveragePlan.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F65 live Prisma repository */
export class PrismaBehavioralRedFlagAuditRepository
  implements
    FeatureStateRepository<
      BehavioralRedFlagAuditRow,
      { readonly flaggedCount: number; readonly iToWeRatioPct: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<BehavioralRedFlagAuditRow | null> {
    return this.db.prodBehavioralRedFlagAudit.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<BehavioralRedFlagAuditRow | null> {
    return this.db.prodBehavioralRedFlagAudit.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<BehavioralRedFlagAuditRow[]> {
    return this.db.prodBehavioralRedFlagAudit.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly flaggedCount: number; readonly iToWeRatioPct: number },
  ): Promise<BehavioralRedFlagAuditRow> {
    return this.db.prodBehavioralRedFlagAudit.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        flaggedCount: input.flaggedCount,
        iToWeRatioPct: input.iToWeRatioPct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly flaggedCount?: number; readonly iToWeRatioPct?: number },
  ): Promise<BehavioralRedFlagAuditRow | null> {
    const res = await this.db.prodBehavioralRedFlagAudit.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.flaggedCount !== undefined ? { flaggedCount: input.flaggedCount } : {}),
        ...(input.iToWeRatioPct !== undefined ? { iToWeRatioPct: input.iToWeRatioPct } : {}),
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
    const res = await this.db.prodBehavioralRedFlagAudit.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
