import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface PacingOverlaySessionRow extends ProdStateRow {
  readonly wpm: number;
  readonly monologueAlertCount: number;
}

export interface WhiteboardDrillSessionRow extends ProdStateRow {
  readonly templateSlug: string;
  readonly bottleneckCount: number;
}

export interface CodeThinkAloudSessionRow extends ProdStateRow {
  readonly language: string;
  readonly alignmentScorePct: number;
}

export interface ConsentDisclosureLogRow extends ProdStateRow {
  readonly policyMode: string;
  readonly covertHooksBlocked: number;
}

export interface LoopNarrativeSessionRow extends ProdStateRow {
  readonly loopKey: string;
  readonly duplicateWarningCnt: number;
}

/** R06-F41 live Prisma repository */
export class PrismaPacingOverlaySessionRepository
  implements
    FeatureStateRepository<
      PacingOverlaySessionRow,
      { readonly wpm: number; readonly monologueAlertCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PacingOverlaySessionRow | null> {
    return this.db.prodPacingOverlaySession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<PacingOverlaySessionRow | null> {
    return this.db.prodPacingOverlaySession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<PacingOverlaySessionRow[]> {
    return this.db.prodPacingOverlaySession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly wpm: number; readonly monologueAlertCount: number },
  ): Promise<PacingOverlaySessionRow> {
    return this.db.prodPacingOverlaySession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        wpm: input.wpm,
        monologueAlertCount: input.monologueAlertCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly wpm?: number; readonly monologueAlertCount?: number },
  ): Promise<PacingOverlaySessionRow | null> {
    const res = await this.db.prodPacingOverlaySession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.wpm !== undefined ? { wpm: input.wpm } : {}),
        ...(input.monologueAlertCount !== undefined
          ? { monologueAlertCount: input.monologueAlertCount }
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
    const res = await this.db.prodPacingOverlaySession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F42 live Prisma repository */
export class PrismaWhiteboardDrillSessionRepository
  implements
    FeatureStateRepository<
      WhiteboardDrillSessionRow,
      { readonly templateSlug: string; readonly bottleneckCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<WhiteboardDrillSessionRow | null> {
    return this.db.prodWhiteboardDrillSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<WhiteboardDrillSessionRow | null> {
    return this.db.prodWhiteboardDrillSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<WhiteboardDrillSessionRow[]> {
    return this.db.prodWhiteboardDrillSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly templateSlug: string; readonly bottleneckCount: number },
  ): Promise<WhiteboardDrillSessionRow> {
    return this.db.prodWhiteboardDrillSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        templateSlug: input.templateSlug,
        bottleneckCount: input.bottleneckCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly templateSlug?: string; readonly bottleneckCount?: number },
  ): Promise<WhiteboardDrillSessionRow | null> {
    const res = await this.db.prodWhiteboardDrillSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.templateSlug !== undefined ? { templateSlug: input.templateSlug } : {}),
        ...(input.bottleneckCount !== undefined ? { bottleneckCount: input.bottleneckCount } : {}),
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
    const res = await this.db.prodWhiteboardDrillSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F43 live Prisma repository */
export class PrismaCodeThinkAloudSessionRepository
  implements
    FeatureStateRepository<
      CodeThinkAloudSessionRow,
      { readonly language: string; readonly alignmentScorePct: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CodeThinkAloudSessionRow | null> {
    return this.db.prodCodeThinkAloudSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CodeThinkAloudSessionRow | null> {
    return this.db.prodCodeThinkAloudSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CodeThinkAloudSessionRow[]> {
    return this.db.prodCodeThinkAloudSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly language: string; readonly alignmentScorePct: number },
  ): Promise<CodeThinkAloudSessionRow> {
    return this.db.prodCodeThinkAloudSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        language: input.language,
        alignmentScorePct: input.alignmentScorePct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly language?: string; readonly alignmentScorePct?: number },
  ): Promise<CodeThinkAloudSessionRow | null> {
    const res = await this.db.prodCodeThinkAloudSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.language !== undefined ? { language: input.language } : {}),
        ...(input.alignmentScorePct !== undefined
          ? { alignmentScorePct: input.alignmentScorePct }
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
    const res = await this.db.prodCodeThinkAloudSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F44 live Prisma repository */
export class PrismaConsentDisclosureLogRepository
  implements
    FeatureStateRepository<
      ConsentDisclosureLogRow,
      { readonly policyMode: string; readonly covertHooksBlocked: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ConsentDisclosureLogRow | null> {
    return this.db.prodConsentDisclosureLog.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ConsentDisclosureLogRow | null> {
    return this.db.prodConsentDisclosureLog.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ConsentDisclosureLogRow[]> {
    return this.db.prodConsentDisclosureLog.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly policyMode: string; readonly covertHooksBlocked: number },
  ): Promise<ConsentDisclosureLogRow> {
    return this.db.prodConsentDisclosureLog.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        policyMode: input.policyMode,
        covertHooksBlocked: input.covertHooksBlocked,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly policyMode?: string; readonly covertHooksBlocked?: number },
  ): Promise<ConsentDisclosureLogRow | null> {
    const res = await this.db.prodConsentDisclosureLog.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.policyMode !== undefined ? { policyMode: input.policyMode } : {}),
        ...(input.covertHooksBlocked !== undefined
          ? { covertHooksBlocked: input.covertHooksBlocked }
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
    const res = await this.db.prodConsentDisclosureLog.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F45 live Prisma repository */
export class PrismaLoopNarrativeSessionRepository
  implements
    FeatureStateRepository<
      LoopNarrativeSessionRow,
      { readonly loopKey: string; readonly duplicateWarningCnt: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<LoopNarrativeSessionRow | null> {
    return this.db.prodLoopNarrativeSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<LoopNarrativeSessionRow | null> {
    return this.db.prodLoopNarrativeSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<LoopNarrativeSessionRow[]> {
    return this.db.prodLoopNarrativeSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly loopKey: string; readonly duplicateWarningCnt: number },
  ): Promise<LoopNarrativeSessionRow> {
    return this.db.prodLoopNarrativeSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        loopKey: input.loopKey,
        duplicateWarningCnt: input.duplicateWarningCnt,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly loopKey?: string; readonly duplicateWarningCnt?: number },
  ): Promise<LoopNarrativeSessionRow | null> {
    const res = await this.db.prodLoopNarrativeSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.loopKey !== undefined ? { loopKey: input.loopKey } : {}),
        ...(input.duplicateWarningCnt !== undefined
          ? { duplicateWarningCnt: input.duplicateWarningCnt }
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
    const res = await this.db.prodLoopNarrativeSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
