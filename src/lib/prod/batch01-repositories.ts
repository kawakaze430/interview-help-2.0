import "server-only";

import type { Prisma } from "@/generated/prisma/client";
import { studioContext } from "./context";
import { prisma } from "@/lib/prisma";

export interface ProdStateRow {
  readonly id: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly status: string;
  readonly version: number;
  readonly payloadJson: unknown;
  readonly resultJson: unknown;
  readonly auditChecksum: string;
  readonly degradedFallbackUsed: boolean;
  readonly deletedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateStateInput {
  readonly tenantId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly status: string;
  readonly payloadJson: Prisma.InputJsonValue;
  readonly resultJson: Prisma.InputJsonValue;
  readonly auditChecksum: string;
  readonly degradedFallbackUsed: boolean;
}

export interface UpdateStateInput {
  readonly tenantId: string;
  readonly id: string;
  readonly expectedVersion: number;
  readonly status: string;
  readonly payloadHash: string;
  readonly payloadJson: Prisma.InputJsonValue;
  readonly resultJson: Prisma.InputJsonValue;
  readonly auditChecksum: string;
  readonly degradedFallbackUsed: boolean;
}

export interface ProdUsageLedgerRepository {
  recordUsage(input: {
    tenantId: string;
    featureCode: string;
    resourceId: string;
    actorId: string;
    unitsConsumed: number;
  }): Promise<void>;
  sumUsage(tenantId: string, featureCode: string): Promise<number>;
}

/**
 * Live Prisma immutable usage ledger repository.
 * DELETE on domain records NEVER deletes or refunds rows here.
 */
export class PrismaUsageLedgerRepository implements ProdUsageLedgerRepository {
  constructor(private readonly db: typeof prisma = prisma) {}

  async recordUsage(input: {
    tenantId: string;
    featureCode: string;
    resourceId: string;
    actorId: string;
    unitsConsumed: number;
  }): Promise<void> {
    const scope = studioContext.getStore();
    if (scope && (input.tenantId !== scope.tenantId || input.actorId !== scope.actorId ||
        input.featureCode !== scope.feature || scope.meteredId)) {
      throw new Error("Usage scope mismatch");
    }
    await this.db.prodUsageLedger.create({ data: { ...input, operation: scope?.operation ?? "create" } });
    if (scope) scope.meteredId = input.resourceId;
  }

  async sumUsage(tenantId: string, featureCode: string): Promise<number> {
    const agg = await this.db.prodUsageLedger.aggregate({
      where: { tenantId, featureCode },
      _sum: { unitsConsumed: true },
    });
    return agg._sum.unitsConsumed ?? 0;
  }
}

export interface FeatureStateRepository<
  Row extends ProdStateRow = ProdStateRow,
  ExtraCreate extends object = object,
> {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<Row | null>;
  findById(tenantId: string, id: string): Promise<Row | null>;
  list(tenantId: string, limit?: number): Promise<Row[]>;
  create(input: CreateStateInput & ExtraCreate): Promise<Row>;
  updateWithVersion(input: UpdateStateInput & Partial<ExtraCreate>): Promise<Row | null>;
  softDelete(tenantId: string, id: string): Promise<boolean>;
}

/** R06-F01 live Prisma repository */
export class PrismaResumeTailoringRepository implements FeatureStateRepository<ProdStateRow> {
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ProdStateRow | null> {
    return this.db.prodResumeTailoringRun.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ProdStateRow | null> {
    return this.db.prodResumeTailoringRun.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ProdStateRow[]> {
    return this.db.prodResumeTailoringRun.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(input: CreateStateInput): Promise<ProdStateRow> {
    return this.db.prodResumeTailoringRun.create({ data: input });
  }

  async updateWithVersion(input: UpdateStateInput): Promise<ProdStateRow | null> {
    const updated = await this.db.prodResumeTailoringRun.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodResumeTailoringRun.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

export interface AtsScoreRow extends ProdStateRow {
  readonly overallScore: number;
  readonly cacheHit: boolean;
}

/** R06-F02 live Prisma repository */
export class PrismaAtsFitScorerRepository
  implements FeatureStateRepository<AtsScoreRow, { overallScore: number; cacheHit: boolean }>
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<AtsScoreRow | null> {
    return this.db.prodAtsFitScoreRun.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AtsScoreRow | null> {
    return this.db.prodAtsFitScoreRun.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AtsScoreRow[]> {
    return this.db.prodAtsFitScoreRun.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { overallScore: number; cacheHit: boolean },
  ): Promise<AtsScoreRow> {
    return this.db.prodAtsFitScoreRun.create({ data: input });
  }

  async updateWithVersion(
    input: UpdateStateInput & { overallScore?: number; cacheHit?: boolean },
  ): Promise<AtsScoreRow | null> {
    const updated = await this.db.prodAtsFitScoreRun.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        ...(input.overallScore !== undefined ? { overallScore: input.overallScore } : {}),
        ...(input.cacheHit !== undefined ? { cacheHit: input.cacheHit } : {}),
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodAtsFitScoreRun.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

export interface GmailSyncRow extends ProdStateRow {
  readonly stage: string;
  readonly lamportClock: number;
}

/** R06-F03 live Prisma repository */
export class PrismaGmailStageSyncRepository
  implements FeatureStateRepository<GmailSyncRow, { stage: string; lamportClock: number }>
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<GmailSyncRow | null> {
    return this.db.prodGmailStageSync.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<GmailSyncRow | null> {
    return this.db.prodGmailStageSync.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<GmailSyncRow[]> {
    return this.db.prodGmailStageSync.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { stage: string; lamportClock: number },
  ): Promise<GmailSyncRow> {
    return this.db.prodGmailStageSync.create({ data: input });
  }

  async updateWithVersion(
    input: UpdateStateInput & { stage?: string; lamportClock?: number },
  ): Promise<GmailSyncRow | null> {
    const updated = await this.db.prodGmailStageSync.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        ...(input.stage !== undefined ? { stage: input.stage } : {}),
        ...(input.lamportClock !== undefined ? { lamportClock: input.lamportClock } : {}),
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodGmailStageSync.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

export interface OfferModelRow extends ProdStateRow {
  readonly totalCompAnnual: number;
  readonly confidenceScore: number;
}

/** R06-F04 live Prisma repository */
export class PrismaOfferModelerRepository
  implements
    FeatureStateRepository<OfferModelRow, { totalCompAnnual: number; confidenceScore: number }>
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<OfferModelRow | null> {
    return this.db.prodOfferModelRun.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<OfferModelRow | null> {
    return this.db.prodOfferModelRun.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<OfferModelRow[]> {
    return this.db.prodOfferModelRun.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { totalCompAnnual: number; confidenceScore: number },
  ): Promise<OfferModelRow> {
    return this.db.prodOfferModelRun.create({ data: input });
  }

  async updateWithVersion(
    input: UpdateStateInput & { totalCompAnnual?: number; confidenceScore?: number },
  ): Promise<OfferModelRow | null> {
    const updated = await this.db.prodOfferModelRun.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        ...(input.totalCompAnnual !== undefined ? { totalCompAnnual: input.totalCompAnnual } : {}),
        ...(input.confidenceScore !== undefined ? { confidenceScore: input.confidenceScore } : {}),
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodOfferModelRun.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

export interface CompanyDossierRow extends ProdStateRow {
  readonly companySlug: string;
  readonly policyVerified: boolean;
}

/** R06-F05 live Prisma repository */
export class PrismaCompanyDossierRepository
  implements
    FeatureStateRepository<CompanyDossierRow, { companySlug: string; policyVerified: boolean }>
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CompanyDossierRow | null> {
    return this.db.prodCompanyDossier.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CompanyDossierRow | null> {
    return this.db.prodCompanyDossier.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CompanyDossierRow[]> {
    return this.db.prodCompanyDossier.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { companySlug: string; policyVerified: boolean },
  ): Promise<CompanyDossierRow> {
    return this.db.prodCompanyDossier.create({ data: input });
  }

  async updateWithVersion(
    input: UpdateStateInput & { companySlug?: string; policyVerified?: boolean },
  ): Promise<CompanyDossierRow | null> {
    const updated = await this.db.prodCompanyDossier.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        ...(input.companySlug !== undefined ? { companySlug: input.companySlug } : {}),
        ...(input.policyVerified !== undefined ? { policyVerified: input.policyVerified } : {}),
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) return null;
    return this.findById(input.tenantId, input.id);
  }

  async softDelete(tenantId: string, id: string): Promise<boolean> {
    const res = await this.db.prodCompanyDossier.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
