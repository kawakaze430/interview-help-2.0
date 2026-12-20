import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface CareerPivotReframeRow extends ProdStateRow {
  readonly pivotQaCount: number;
  readonly pitchWordCount: number;
}

export interface ConsentQuickCardRow extends ProdStateRow {
  readonly matchedCardCount: number;
  readonly lookupLatencyMs: number;
}

export interface AsyncVideoBoothRow extends ProdStateRow {
  readonly prepSeconds: number;
  readonly recordSeconds: number;
  readonly rubricScorePct: number;
}

export interface E2eeInterviewVaultRow extends ProdStateRow {
  readonly plaintextStoredBytes: number;
  readonly cryptoShredded: boolean;
}

export interface CohortPrepPackRow extends ProdStateRow {
  readonly packSignatureValid: boolean;
  readonly adminReadBlocked: boolean;
}

/** R06-F71 live Prisma repository */
export class PrismaCareerPivotReframeRepository
  implements
    FeatureStateRepository<
      CareerPivotReframeRow,
      { readonly pivotQaCount: number; readonly pitchWordCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CareerPivotReframeRow | null> {
    return this.db.prodCareerPivotReframe.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CareerPivotReframeRow | null> {
    return this.db.prodCareerPivotReframe.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CareerPivotReframeRow[]> {
    return this.db.prodCareerPivotReframe.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly pivotQaCount: number; readonly pitchWordCount: number },
  ): Promise<CareerPivotReframeRow> {
    return this.db.prodCareerPivotReframe.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        pivotQaCount: input.pivotQaCount,
        pitchWordCount: input.pitchWordCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly pivotQaCount?: number; readonly pitchWordCount?: number },
  ): Promise<CareerPivotReframeRow | null> {
    const res = await this.db.prodCareerPivotReframe.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.pivotQaCount !== undefined ? { pivotQaCount: input.pivotQaCount } : {}),
        ...(input.pitchWordCount !== undefined ? { pitchWordCount: input.pitchWordCount } : {}),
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
    const res = await this.db.prodCareerPivotReframe.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F72 live Prisma repository */
export class PrismaConsentQuickCardRepository
  implements
    FeatureStateRepository<
      ConsentQuickCardRow,
      { readonly matchedCardCount: number; readonly lookupLatencyMs: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ConsentQuickCardRow | null> {
    return this.db.prodConsentQuickCard.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ConsentQuickCardRow | null> {
    return this.db.prodConsentQuickCard.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ConsentQuickCardRow[]> {
    return this.db.prodConsentQuickCard.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly matchedCardCount: number; readonly lookupLatencyMs: number },
  ): Promise<ConsentQuickCardRow> {
    return this.db.prodConsentQuickCard.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        matchedCardCount: input.matchedCardCount,
        lookupLatencyMs: input.lookupLatencyMs,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly matchedCardCount?: number;
      readonly lookupLatencyMs?: number;
    },
  ): Promise<ConsentQuickCardRow | null> {
    const res = await this.db.prodConsentQuickCard.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.matchedCardCount !== undefined
          ? { matchedCardCount: input.matchedCardCount }
          : {}),
        ...(input.lookupLatencyMs !== undefined ? { lookupLatencyMs: input.lookupLatencyMs } : {}),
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
    const res = await this.db.prodConsentQuickCard.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F73 live Prisma repository */
export class PrismaAsyncVideoBoothRepository
  implements
    FeatureStateRepository<
      AsyncVideoBoothRow,
      {
        readonly prepSeconds: number;
        readonly recordSeconds: number;
        readonly rubricScorePct: number;
      }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AsyncVideoBoothRow | null> {
    return this.db.prodAsyncVideoBooth.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AsyncVideoBoothRow | null> {
    return this.db.prodAsyncVideoBooth.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AsyncVideoBoothRow[]> {
    return this.db.prodAsyncVideoBooth.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly prepSeconds: number;
      readonly recordSeconds: number;
      readonly rubricScorePct: number;
    },
  ): Promise<AsyncVideoBoothRow> {
    return this.db.prodAsyncVideoBooth.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        prepSeconds: input.prepSeconds,
        recordSeconds: input.recordSeconds,
        rubricScorePct: input.rubricScorePct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly prepSeconds?: number;
      readonly recordSeconds?: number;
      readonly rubricScorePct?: number;
    },
  ): Promise<AsyncVideoBoothRow | null> {
    const res = await this.db.prodAsyncVideoBooth.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.prepSeconds !== undefined ? { prepSeconds: input.prepSeconds } : {}),
        ...(input.recordSeconds !== undefined ? { recordSeconds: input.recordSeconds } : {}),
        ...(input.rubricScorePct !== undefined ? { rubricScorePct: input.rubricScorePct } : {}),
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
    const res = await this.db.prodAsyncVideoBooth.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F74 live Prisma repository */
export class PrismaE2eeInterviewVaultRepository
  implements
    FeatureStateRepository<
      E2eeInterviewVaultRow,
      { readonly plaintextStoredBytes: number; readonly cryptoShredded: boolean }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<E2eeInterviewVaultRow | null> {
    return this.db.prodE2eeInterviewVault.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<E2eeInterviewVaultRow | null> {
    return this.db.prodE2eeInterviewVault.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<E2eeInterviewVaultRow[]> {
    return this.db.prodE2eeInterviewVault.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly plaintextStoredBytes: number;
      readonly cryptoShredded: boolean;
    },
  ): Promise<E2eeInterviewVaultRow> {
    return this.db.prodE2eeInterviewVault.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        plaintextStoredBytes: input.plaintextStoredBytes,
        cryptoShredded: input.cryptoShredded,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly plaintextStoredBytes?: number;
      readonly cryptoShredded?: boolean;
    },
  ): Promise<E2eeInterviewVaultRow | null> {
    const res = await this.db.prodE2eeInterviewVault.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.plaintextStoredBytes !== undefined
          ? { plaintextStoredBytes: input.plaintextStoredBytes }
          : {}),
        ...(input.cryptoShredded !== undefined ? { cryptoShredded: input.cryptoShredded } : {}),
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
    const res = await this.db.prodE2eeInterviewVault.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "SHREDDED", cryptoShredded: true },
    });
    return res.count > 0;
  }
}

/** R06-F75 live Prisma repository */
export class PrismaCohortPrepPackRepository
  implements
    FeatureStateRepository<
      CohortPrepPackRow,
      { readonly packSignatureValid: boolean; readonly adminReadBlocked: boolean }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CohortPrepPackRow | null> {
    return this.db.prodCohortPrepPack.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CohortPrepPackRow | null> {
    return this.db.prodCohortPrepPack.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CohortPrepPackRow[]> {
    return this.db.prodCohortPrepPack.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly packSignatureValid: boolean;
      readonly adminReadBlocked: boolean;
    },
  ): Promise<CohortPrepPackRow> {
    return this.db.prodCohortPrepPack.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        packSignatureValid: input.packSignatureValid,
        adminReadBlocked: input.adminReadBlocked,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly packSignatureValid?: boolean;
      readonly adminReadBlocked?: boolean;
    },
  ): Promise<CohortPrepPackRow | null> {
    const res = await this.db.prodCohortPrepPack.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.packSignatureValid !== undefined
          ? { packSignatureValid: input.packSignatureValid }
          : {}),
        ...(input.adminReadBlocked !== undefined
          ? { adminReadBlocked: input.adminReadBlocked }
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
    const res = await this.db.prodCohortPrepPack.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
