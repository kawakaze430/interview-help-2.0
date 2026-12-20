import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface CompanyIntelDossierRow extends ProdStateRow {
  readonly companyTicker: string;
  readonly citedClaimsCount: number;
}

export interface StressInterrupterSimRow extends ProdStateRow {
  readonly toneProfile: string;
  readonly interruptionCount: number;
}

export interface AccentClaritySessionRow extends ProdStateRow {
  readonly flaggedTermsCount: number;
  readonly clarityScorePct: number;
}

export interface MultiPersonaPanelSessionRow extends ProdStateRow {
  readonly panelistCount: number;
  readonly crossProbeCount: number;
}

export interface PostInterviewMemoryDumpRow extends ProdStateRow {
  readonly extractedQuestions: number;
  readonly identifiedGaps: number;
}

/** R06-F46 live Prisma repository */
export class PrismaCompanyIntelDossierRepository
  implements
    FeatureStateRepository<
      CompanyIntelDossierRow,
      { readonly companyTicker: string; readonly citedClaimsCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CompanyIntelDossierRow | null> {
    return this.db.prodCompanyIntelDossier.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CompanyIntelDossierRow | null> {
    return this.db.prodCompanyIntelDossier.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CompanyIntelDossierRow[]> {
    return this.db.prodCompanyIntelDossier.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly companyTicker: string; readonly citedClaimsCount: number },
  ): Promise<CompanyIntelDossierRow> {
    return this.db.prodCompanyIntelDossier.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        companyTicker: input.companyTicker,
        citedClaimsCount: input.citedClaimsCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly companyTicker?: string; readonly citedClaimsCount?: number },
  ): Promise<CompanyIntelDossierRow | null> {
    const res = await this.db.prodCompanyIntelDossier.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.companyTicker !== undefined ? { companyTicker: input.companyTicker } : {}),
        ...(input.citedClaimsCount !== undefined ? { citedClaimsCount: input.citedClaimsCount } : {}),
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
    const res = await this.db.prodCompanyIntelDossier.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F47 live Prisma repository */
export class PrismaStressInterrupterSimRepository
  implements
    FeatureStateRepository<
      StressInterrupterSimRow,
      { readonly toneProfile: string; readonly interruptionCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<StressInterrupterSimRow | null> {
    return this.db.prodStressInterrupterSim.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<StressInterrupterSimRow | null> {
    return this.db.prodStressInterrupterSim.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<StressInterrupterSimRow[]> {
    return this.db.prodStressInterrupterSim.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly toneProfile: string; readonly interruptionCount: number },
  ): Promise<StressInterrupterSimRow> {
    return this.db.prodStressInterrupterSim.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        toneProfile: input.toneProfile,
        interruptionCount: input.interruptionCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly toneProfile?: string; readonly interruptionCount?: number },
  ): Promise<StressInterrupterSimRow | null> {
    const res = await this.db.prodStressInterrupterSim.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.toneProfile !== undefined ? { toneProfile: input.toneProfile } : {}),
        ...(input.interruptionCount !== undefined
          ? { interruptionCount: input.interruptionCount }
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
    const res = await this.db.prodStressInterrupterSim.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F48 live Prisma repository */
export class PrismaAccentClaritySessionRepository
  implements
    FeatureStateRepository<
      AccentClaritySessionRow,
      { readonly flaggedTermsCount: number; readonly clarityScorePct: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AccentClaritySessionRow | null> {
    return this.db.prodAccentClaritySession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AccentClaritySessionRow | null> {
    return this.db.prodAccentClaritySession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AccentClaritySessionRow[]> {
    return this.db.prodAccentClaritySession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly flaggedTermsCount: number; readonly clarityScorePct: number },
  ): Promise<AccentClaritySessionRow> {
    return this.db.prodAccentClaritySession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        flaggedTermsCount: input.flaggedTermsCount,
        clarityScorePct: input.clarityScorePct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly flaggedTermsCount?: number; readonly clarityScorePct?: number },
  ): Promise<AccentClaritySessionRow | null> {
    const res = await this.db.prodAccentClaritySession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.flaggedTermsCount !== undefined
          ? { flaggedTermsCount: input.flaggedTermsCount }
          : {}),
        ...(input.clarityScorePct !== undefined ? { clarityScorePct: input.clarityScorePct } : {}),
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
    const res = await this.db.prodAccentClaritySession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F49 live Prisma repository */
export class PrismaMultiPersonaPanelSessionRepository
  implements
    FeatureStateRepository<
      MultiPersonaPanelSessionRow,
      { readonly panelistCount: number; readonly crossProbeCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<MultiPersonaPanelSessionRow | null> {
    return this.db.prodMultiPersonaPanelSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<MultiPersonaPanelSessionRow | null> {
    return this.db.prodMultiPersonaPanelSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<MultiPersonaPanelSessionRow[]> {
    return this.db.prodMultiPersonaPanelSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly panelistCount: number; readonly crossProbeCount: number },
  ): Promise<MultiPersonaPanelSessionRow> {
    return this.db.prodMultiPersonaPanelSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        panelistCount: input.panelistCount,
        crossProbeCount: input.crossProbeCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly panelistCount?: number; readonly crossProbeCount?: number },
  ): Promise<MultiPersonaPanelSessionRow | null> {
    const res = await this.db.prodMultiPersonaPanelSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.panelistCount !== undefined ? { panelistCount: input.panelistCount } : {}),
        ...(input.crossProbeCount !== undefined ? { crossProbeCount: input.crossProbeCount } : {}),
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
    const res = await this.db.prodMultiPersonaPanelSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F50 live Prisma repository */
export class PrismaPostInterviewMemoryDumpRepository
  implements
    FeatureStateRepository<
      PostInterviewMemoryDumpRow,
      { readonly extractedQuestions: number; readonly identifiedGaps: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PostInterviewMemoryDumpRow | null> {
    return this.db.prodPostInterviewMemoryDump.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<PostInterviewMemoryDumpRow | null> {
    return this.db.prodPostInterviewMemoryDump.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<PostInterviewMemoryDumpRow[]> {
    return this.db.prodPostInterviewMemoryDump.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly extractedQuestions: number; readonly identifiedGaps: number },
  ): Promise<PostInterviewMemoryDumpRow> {
    return this.db.prodPostInterviewMemoryDump.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        extractedQuestions: input.extractedQuestions,
        identifiedGaps: input.identifiedGaps,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly extractedQuestions?: number; readonly identifiedGaps?: number },
  ): Promise<PostInterviewMemoryDumpRow | null> {
    const res = await this.db.prodPostInterviewMemoryDump.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.extractedQuestions !== undefined
          ? { extractedQuestions: input.extractedQuestions }
          : {}),
        ...(input.identifiedGaps !== undefined ? { identifiedGaps: input.identifiedGaps } : {}),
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
    const res = await this.db.prodPostInterviewMemoryDump.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
