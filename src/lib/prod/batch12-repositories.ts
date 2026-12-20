import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface WeakSpotScheduleRow extends ProdStateRow {
  readonly autoRequeuedCount: number;
  readonly totalDrillsCount: number;
}

export interface DomainCaseStudySimRow extends ProdStateRow {
  readonly verticalPack: string;
  readonly packCatalogCount: number;
}

export interface PreCallGroundingSessionRow extends ProdStateRow {
  readonly durationSec: number;
  readonly calmReadinessPct: number;
}

export interface ProjectKnowledgeGraphRow extends ProdStateRow {
  readonly nodeCount: number;
  readonly twoHopMatchesCount: number;
}

export interface JargonTranslatorDrillRow extends ProdStateRow {
  readonly audiencePersona: string;
  readonly clarityScore1To5: number;
}

/** R06-F56 live Prisma repository */
export class PrismaWeakSpotScheduleRepository
  implements
    FeatureStateRepository<
      WeakSpotScheduleRow,
      { readonly autoRequeuedCount: number; readonly totalDrillsCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<WeakSpotScheduleRow | null> {
    return this.db.prodWeakSpotSchedule.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<WeakSpotScheduleRow | null> {
    return this.db.prodWeakSpotSchedule.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<WeakSpotScheduleRow[]> {
    return this.db.prodWeakSpotSchedule.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly autoRequeuedCount: number; readonly totalDrillsCount: number },
  ): Promise<WeakSpotScheduleRow> {
    return this.db.prodWeakSpotSchedule.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        autoRequeuedCount: input.autoRequeuedCount,
        totalDrillsCount: input.totalDrillsCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly autoRequeuedCount?: number; readonly totalDrillsCount?: number },
  ): Promise<WeakSpotScheduleRow | null> {
    const res = await this.db.prodWeakSpotSchedule.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.autoRequeuedCount !== undefined
          ? { autoRequeuedCount: input.autoRequeuedCount }
          : {}),
        ...(input.totalDrillsCount !== undefined
          ? { totalDrillsCount: input.totalDrillsCount }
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
    const res = await this.db.prodWeakSpotSchedule.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F57 live Prisma repository */
export class PrismaDomainCaseStudySimRepository
  implements
    FeatureStateRepository<
      DomainCaseStudySimRow,
      { readonly verticalPack: string; readonly packCatalogCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<DomainCaseStudySimRow | null> {
    return this.db.prodDomainCaseStudySim.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<DomainCaseStudySimRow | null> {
    return this.db.prodDomainCaseStudySim.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<DomainCaseStudySimRow[]> {
    return this.db.prodDomainCaseStudySim.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly verticalPack: string; readonly packCatalogCount: number },
  ): Promise<DomainCaseStudySimRow> {
    return this.db.prodDomainCaseStudySim.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        verticalPack: input.verticalPack,
        packCatalogCount: input.packCatalogCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly verticalPack?: string; readonly packCatalogCount?: number },
  ): Promise<DomainCaseStudySimRow | null> {
    const res = await this.db.prodDomainCaseStudySim.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.verticalPack !== undefined ? { verticalPack: input.verticalPack } : {}),
        ...(input.packCatalogCount !== undefined
          ? { packCatalogCount: input.packCatalogCount }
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
    const res = await this.db.prodDomainCaseStudySim.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F58 live Prisma repository */
export class PrismaPreCallGroundingSessionRepository
  implements
    FeatureStateRepository<
      PreCallGroundingSessionRow,
      { readonly durationSec: number; readonly calmReadinessPct: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PreCallGroundingSessionRow | null> {
    return this.db.prodPreCallGroundingSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<PreCallGroundingSessionRow | null> {
    return this.db.prodPreCallGroundingSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<PreCallGroundingSessionRow[]> {
    return this.db.prodPreCallGroundingSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly durationSec: number; readonly calmReadinessPct: number },
  ): Promise<PreCallGroundingSessionRow> {
    return this.db.prodPreCallGroundingSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        durationSec: input.durationSec,
        calmReadinessPct: input.calmReadinessPct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly durationSec?: number; readonly calmReadinessPct?: number },
  ): Promise<PreCallGroundingSessionRow | null> {
    const res = await this.db.prodPreCallGroundingSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
        ...(input.calmReadinessPct !== undefined
          ? { calmReadinessPct: input.calmReadinessPct }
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
    const res = await this.db.prodPreCallGroundingSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F59 live Prisma repository */
export class PrismaProjectKnowledgeGraphRepository
  implements
    FeatureStateRepository<
      ProjectKnowledgeGraphRow,
      { readonly nodeCount: number; readonly twoHopMatchesCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ProjectKnowledgeGraphRow | null> {
    return this.db.prodProjectKnowledgeGraph.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ProjectKnowledgeGraphRow | null> {
    return this.db.prodProjectKnowledgeGraph.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ProjectKnowledgeGraphRow[]> {
    return this.db.prodProjectKnowledgeGraph.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly nodeCount: number; readonly twoHopMatchesCount: number },
  ): Promise<ProjectKnowledgeGraphRow> {
    return this.db.prodProjectKnowledgeGraph.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        nodeCount: input.nodeCount,
        twoHopMatchesCount: input.twoHopMatchesCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly nodeCount?: number; readonly twoHopMatchesCount?: number },
  ): Promise<ProjectKnowledgeGraphRow | null> {
    const res = await this.db.prodProjectKnowledgeGraph.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.nodeCount !== undefined ? { nodeCount: input.nodeCount } : {}),
        ...(input.twoHopMatchesCount !== undefined
          ? { twoHopMatchesCount: input.twoHopMatchesCount }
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
    const res = await this.db.prodProjectKnowledgeGraph.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F60 live Prisma repository */
export class PrismaJargonTranslatorDrillRepository
  implements
    FeatureStateRepository<
      JargonTranslatorDrillRow,
      { readonly audiencePersona: string; readonly clarityScore1To5: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<JargonTranslatorDrillRow | null> {
    return this.db.prodJargonTranslatorDrill.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<JargonTranslatorDrillRow | null> {
    return this.db.prodJargonTranslatorDrill.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<JargonTranslatorDrillRow[]> {
    return this.db.prodJargonTranslatorDrill.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly audiencePersona: string; readonly clarityScore1To5: number },
  ): Promise<JargonTranslatorDrillRow> {
    return this.db.prodJargonTranslatorDrill.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        audiencePersona: input.audiencePersona,
        clarityScore1To5: input.clarityScore1To5,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly audiencePersona?: string; readonly clarityScore1To5?: number },
  ): Promise<JargonTranslatorDrillRow | null> {
    const res = await this.db.prodJargonTranslatorDrill.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.audiencePersona !== undefined ? { audiencePersona: input.audiencePersona } : {}),
        ...(input.clarityScore1To5 !== undefined
          ? { clarityScore1To5: input.clarityScore1To5 }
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
    const res = await this.db.prodJargonTranslatorDrill.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
