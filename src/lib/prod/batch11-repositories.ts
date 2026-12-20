import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface TakeHomeRepoReviewRow extends ProdStateRow {
  readonly repoName: string;
  readonly defenseQuestionCount: number;
}

export interface StoryAntiRepetitionGuardRow extends ProdStateRow {
  readonly maxCosinePct: number;
  readonly nudgeTriggered: boolean;
}

export interface ExecAmbiguityDrillRow extends ProdStateRow {
  readonly levelBand: string;
  readonly overallScorePct: number;
}

export interface CompNegotiationRoleplayRow extends ProdStateRow {
  readonly scenarioCount: number;
  readonly targetTotalCompUsd: number;
}

export interface BlindPeerSwapMatchRow extends ProdStateRow {
  readonly blindAlias: string;
  readonly levelBand: string;
}

/** R06-F51 live Prisma repository */
export class PrismaTakeHomeRepoReviewRepository
  implements
    FeatureStateRepository<
      TakeHomeRepoReviewRow,
      { readonly repoName: string; readonly defenseQuestionCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<TakeHomeRepoReviewRow | null> {
    return this.db.prodTakeHomeRepoReview.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<TakeHomeRepoReviewRow | null> {
    return this.db.prodTakeHomeRepoReview.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<TakeHomeRepoReviewRow[]> {
    return this.db.prodTakeHomeRepoReview.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly repoName: string; readonly defenseQuestionCount: number },
  ): Promise<TakeHomeRepoReviewRow> {
    return this.db.prodTakeHomeRepoReview.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        repoName: input.repoName,
        defenseQuestionCount: input.defenseQuestionCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly repoName?: string; readonly defenseQuestionCount?: number },
  ): Promise<TakeHomeRepoReviewRow | null> {
    const res = await this.db.prodTakeHomeRepoReview.updateMany({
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
        ...(input.defenseQuestionCount !== undefined
          ? { defenseQuestionCount: input.defenseQuestionCount }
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
    const res = await this.db.prodTakeHomeRepoReview.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F52 live Prisma repository */
export class PrismaStoryAntiRepetitionGuardRepository
  implements
    FeatureStateRepository<
      StoryAntiRepetitionGuardRow,
      { readonly maxCosinePct: number; readonly nudgeTriggered: boolean }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<StoryAntiRepetitionGuardRow | null> {
    return this.db.prodStoryAntiRepetitionGuard.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<StoryAntiRepetitionGuardRow | null> {
    return this.db.prodStoryAntiRepetitionGuard.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<StoryAntiRepetitionGuardRow[]> {
    return this.db.prodStoryAntiRepetitionGuard.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly maxCosinePct: number; readonly nudgeTriggered: boolean },
  ): Promise<StoryAntiRepetitionGuardRow> {
    return this.db.prodStoryAntiRepetitionGuard.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        maxCosinePct: input.maxCosinePct,
        nudgeTriggered: input.nudgeTriggered,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly maxCosinePct?: number; readonly nudgeTriggered?: boolean },
  ): Promise<StoryAntiRepetitionGuardRow | null> {
    const res = await this.db.prodStoryAntiRepetitionGuard.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.maxCosinePct !== undefined ? { maxCosinePct: input.maxCosinePct } : {}),
        ...(input.nudgeTriggered !== undefined ? { nudgeTriggered: input.nudgeTriggered } : {}),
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
    const res = await this.db.prodStoryAntiRepetitionGuard.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F53 live Prisma repository */
export class PrismaExecAmbiguityDrillRepository
  implements
    FeatureStateRepository<
      ExecAmbiguityDrillRow,
      { readonly levelBand: string; readonly overallScorePct: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ExecAmbiguityDrillRow | null> {
    return this.db.prodExecAmbiguityDrill.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ExecAmbiguityDrillRow | null> {
    return this.db.prodExecAmbiguityDrill.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ExecAmbiguityDrillRow[]> {
    return this.db.prodExecAmbiguityDrill.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly levelBand: string; readonly overallScorePct: number },
  ): Promise<ExecAmbiguityDrillRow> {
    return this.db.prodExecAmbiguityDrill.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        levelBand: input.levelBand,
        overallScorePct: input.overallScorePct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly levelBand?: string; readonly overallScorePct?: number },
  ): Promise<ExecAmbiguityDrillRow | null> {
    const res = await this.db.prodExecAmbiguityDrill.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.levelBand !== undefined ? { levelBand: input.levelBand } : {}),
        ...(input.overallScorePct !== undefined ? { overallScorePct: input.overallScorePct } : {}),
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
    const res = await this.db.prodExecAmbiguityDrill.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F54 live Prisma repository */
export class PrismaCompNegotiationRoleplayRepository
  implements
    FeatureStateRepository<
      CompNegotiationRoleplayRow,
      { readonly scenarioCount: number; readonly targetTotalCompUsd: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CompNegotiationRoleplayRow | null> {
    return this.db.prodCompNegotiationRoleplay.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CompNegotiationRoleplayRow | null> {
    return this.db.prodCompNegotiationRoleplay.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CompNegotiationRoleplayRow[]> {
    return this.db.prodCompNegotiationRoleplay.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly scenarioCount: number; readonly targetTotalCompUsd: number },
  ): Promise<CompNegotiationRoleplayRow> {
    return this.db.prodCompNegotiationRoleplay.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        scenarioCount: input.scenarioCount,
        targetTotalCompUsd: input.targetTotalCompUsd,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly scenarioCount?: number; readonly targetTotalCompUsd?: number },
  ): Promise<CompNegotiationRoleplayRow | null> {
    const res = await this.db.prodCompNegotiationRoleplay.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.scenarioCount !== undefined ? { scenarioCount: input.scenarioCount } : {}),
        ...(input.targetTotalCompUsd !== undefined
          ? { targetTotalCompUsd: input.targetTotalCompUsd }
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
    const res = await this.db.prodCompNegotiationRoleplay.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F55 live Prisma repository */
export class PrismaBlindPeerSwapMatchRepository
  implements
    FeatureStateRepository<
      BlindPeerSwapMatchRow,
      { readonly blindAlias: string; readonly levelBand: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<BlindPeerSwapMatchRow | null> {
    return this.db.prodBlindPeerSwapMatch.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<BlindPeerSwapMatchRow | null> {
    return this.db.prodBlindPeerSwapMatch.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<BlindPeerSwapMatchRow[]> {
    return this.db.prodBlindPeerSwapMatch.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly blindAlias: string; readonly levelBand: string },
  ): Promise<BlindPeerSwapMatchRow> {
    return this.db.prodBlindPeerSwapMatch.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        blindAlias: input.blindAlias,
        levelBand: input.levelBand,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly blindAlias?: string; readonly levelBand?: string },
  ): Promise<BlindPeerSwapMatchRow | null> {
    const res = await this.db.prodBlindPeerSwapMatch.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.blindAlias !== undefined ? { blindAlias: input.blindAlias } : {}),
        ...(input.levelBand !== undefined ? { levelBand: input.levelBand } : {}),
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
    const res = await this.db.prodBlindPeerSwapMatch.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
