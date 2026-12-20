import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface CommsDeliveryLogRow extends ProdStateRow {
  readonly senderDomain: string;
  readonly recipientCount: number;
}

export interface EnterpriseScimSyncRow extends ProdStateRow {
  readonly idpProtocol: string;
  readonly syncedTupleCount: number;
}

export interface GraphSyncEntityRow extends ProdStateRow {
  readonly graphNamespace: string;
  readonly hopCount: number;
}

export interface AudioMediaSessionRow extends ProdStateRow {
  readonly localeCode: string;
  readonly ttfaMs: number;
}

export interface OcrExtractionJobRow extends ProdStateRow {
  readonly ocrEngine: string;
  readonly pageCount: number;
}

/** R06-F26 live Prisma repository */
export class PrismaCommsDeliveryLogRepository
  implements
    FeatureStateRepository<
      CommsDeliveryLogRow,
      { readonly senderDomain: string; readonly recipientCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CommsDeliveryLogRow | null> {
    return this.db.prodCommsDeliveryLog.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CommsDeliveryLogRow | null> {
    return this.db.prodCommsDeliveryLog.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CommsDeliveryLogRow[]> {
    return this.db.prodCommsDeliveryLog.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly senderDomain: string; readonly recipientCount: number },
  ): Promise<CommsDeliveryLogRow> {
    return this.db.prodCommsDeliveryLog.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        senderDomain: input.senderDomain,
        recipientCount: input.recipientCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly senderDomain?: string; readonly recipientCount?: number },
  ): Promise<CommsDeliveryLogRow | null> {
    const res = await this.db.prodCommsDeliveryLog.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.senderDomain !== undefined ? { senderDomain: input.senderDomain } : {}),
        ...(input.recipientCount !== undefined ? { recipientCount: input.recipientCount } : {}),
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
    const res = await this.db.prodCommsDeliveryLog.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F27 live Prisma repository */
export class PrismaEnterpriseScimSyncRepository
  implements
    FeatureStateRepository<
      EnterpriseScimSyncRow,
      { readonly idpProtocol: string; readonly syncedTupleCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EnterpriseScimSyncRow | null> {
    return this.db.prodEnterpriseScimSync.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<EnterpriseScimSyncRow | null> {
    return this.db.prodEnterpriseScimSync.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<EnterpriseScimSyncRow[]> {
    return this.db.prodEnterpriseScimSync.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly idpProtocol: string; readonly syncedTupleCount: number },
  ): Promise<EnterpriseScimSyncRow> {
    return this.db.prodEnterpriseScimSync.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        idpProtocol: input.idpProtocol,
        syncedTupleCount: input.syncedTupleCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly idpProtocol?: string; readonly syncedTupleCount?: number },
  ): Promise<EnterpriseScimSyncRow | null> {
    const res = await this.db.prodEnterpriseScimSync.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.idpProtocol !== undefined ? { idpProtocol: input.idpProtocol } : {}),
        ...(input.syncedTupleCount !== undefined
          ? { syncedTupleCount: input.syncedTupleCount }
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
    const res = await this.db.prodEnterpriseScimSync.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F28 live Prisma repository */
export class PrismaGraphSyncEntityRepository
  implements
    FeatureStateRepository<
      GraphSyncEntityRow,
      { readonly graphNamespace: string; readonly hopCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<GraphSyncEntityRow | null> {
    return this.db.prodGraphSyncEntity.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<GraphSyncEntityRow | null> {
    return this.db.prodGraphSyncEntity.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<GraphSyncEntityRow[]> {
    return this.db.prodGraphSyncEntity.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly graphNamespace: string; readonly hopCount: number },
  ): Promise<GraphSyncEntityRow> {
    return this.db.prodGraphSyncEntity.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        graphNamespace: input.graphNamespace,
        hopCount: input.hopCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly graphNamespace?: string; readonly hopCount?: number },
  ): Promise<GraphSyncEntityRow | null> {
    const res = await this.db.prodGraphSyncEntity.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.graphNamespace !== undefined ? { graphNamespace: input.graphNamespace } : {}),
        ...(input.hopCount !== undefined ? { hopCount: input.hopCount } : {}),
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
    const res = await this.db.prodGraphSyncEntity.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F29 live Prisma repository */
export class PrismaAudioMediaSessionRepository
  implements
    FeatureStateRepository<
      AudioMediaSessionRow,
      { readonly localeCode: string; readonly ttfaMs: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AudioMediaSessionRow | null> {
    return this.db.prodAudioMediaSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AudioMediaSessionRow | null> {
    return this.db.prodAudioMediaSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AudioMediaSessionRow[]> {
    return this.db.prodAudioMediaSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly localeCode: string; readonly ttfaMs: number },
  ): Promise<AudioMediaSessionRow> {
    return this.db.prodAudioMediaSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        localeCode: input.localeCode,
        ttfaMs: input.ttfaMs,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly localeCode?: string; readonly ttfaMs?: number },
  ): Promise<AudioMediaSessionRow | null> {
    const res = await this.db.prodAudioMediaSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.localeCode !== undefined ? { localeCode: input.localeCode } : {}),
        ...(input.ttfaMs !== undefined ? { ttfaMs: input.ttfaMs } : {}),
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
    const res = await this.db.prodAudioMediaSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F30 live Prisma repository */
export class PrismaOcrExtractionJobRepository
  implements
    FeatureStateRepository<
      OcrExtractionJobRow,
      { readonly ocrEngine: string; readonly pageCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OcrExtractionJobRow | null> {
    return this.db.prodOcrExtractionJob.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<OcrExtractionJobRow | null> {
    return this.db.prodOcrExtractionJob.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<OcrExtractionJobRow[]> {
    return this.db.prodOcrExtractionJob.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly ocrEngine: string; readonly pageCount: number },
  ): Promise<OcrExtractionJobRow> {
    return this.db.prodOcrExtractionJob.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        ocrEngine: input.ocrEngine,
        pageCount: input.pageCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly ocrEngine?: string; readonly pageCount?: number },
  ): Promise<OcrExtractionJobRow | null> {
    const res = await this.db.prodOcrExtractionJob.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.ocrEngine !== undefined ? { ocrEngine: input.ocrEngine } : {}),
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
    const res = await this.db.prodOcrExtractionJob.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
