import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface ApiKeyGrantRow extends ProdStateRow {
  readonly grantScope: string;
  readonly contractVersion: string;
}

export interface StoragePartitionCatalogRow extends ProdStateRow {
  readonly partitionKey: string;
  readonly retentionDays: number;
}

export interface SecurityAuditLedgerRow extends ProdStateRow {
  readonly vaultResourceId: string;
  readonly decisionEffect: string;
}

export interface OnboardingProgressRow extends ProdStateRow {
  readonly templateSlug: string;
  readonly completionPercent: number;
}

export interface BillingEntitlementRow extends ProdStateRow {
  readonly planTier: string;
  readonly meteredUnits: number;
}

/** R06-F16 live Prisma repository */
export class PrismaApiKeyGrantRepository
  implements
    FeatureStateRepository<
      ApiKeyGrantRow,
      { readonly grantScope: string; readonly contractVersion: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ApiKeyGrantRow | null> {
    return this.db.prodApiKeyGrant.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ApiKeyGrantRow | null> {
    return this.db.prodApiKeyGrant.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ApiKeyGrantRow[]> {
    return this.db.prodApiKeyGrant.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly grantScope: string; readonly contractVersion: string },
  ): Promise<ApiKeyGrantRow> {
    return this.db.prodApiKeyGrant.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        grantScope: input.grantScope,
        contractVersion: input.contractVersion,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly grantScope?: string; readonly contractVersion?: string },
  ): Promise<ApiKeyGrantRow | null> {
    const res = await this.db.prodApiKeyGrant.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.grantScope !== undefined ? { grantScope: input.grantScope } : {}),
        ...(input.contractVersion !== undefined ? { contractVersion: input.contractVersion } : {}),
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
    const res = await this.db.prodApiKeyGrant.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F17 live Prisma repository */
export class PrismaStoragePartitionCatalogRepository
  implements
    FeatureStateRepository<
      StoragePartitionCatalogRow,
      { readonly partitionKey: string; readonly retentionDays: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<StoragePartitionCatalogRow | null> {
    return this.db.prodStoragePartitionCatalog.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<StoragePartitionCatalogRow | null> {
    return this.db.prodStoragePartitionCatalog.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<StoragePartitionCatalogRow[]> {
    return this.db.prodStoragePartitionCatalog.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly partitionKey: string; readonly retentionDays: number },
  ): Promise<StoragePartitionCatalogRow> {
    return this.db.prodStoragePartitionCatalog.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        partitionKey: input.partitionKey,
        retentionDays: input.retentionDays,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly partitionKey?: string; readonly retentionDays?: number },
  ): Promise<StoragePartitionCatalogRow | null> {
    const res = await this.db.prodStoragePartitionCatalog.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.partitionKey !== undefined ? { partitionKey: input.partitionKey } : {}),
        ...(input.retentionDays !== undefined ? { retentionDays: input.retentionDays } : {}),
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
    const res = await this.db.prodStoragePartitionCatalog.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F18 live Prisma repository */
export class PrismaSecurityAuditLedgerRepository
  implements
    FeatureStateRepository<
      SecurityAuditLedgerRow,
      { readonly vaultResourceId: string; readonly decisionEffect: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<SecurityAuditLedgerRow | null> {
    return this.db.prodSecurityAuditLedger.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<SecurityAuditLedgerRow | null> {
    return this.db.prodSecurityAuditLedger.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<SecurityAuditLedgerRow[]> {
    return this.db.prodSecurityAuditLedger.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly vaultResourceId: string;
      readonly decisionEffect: string;
    },
  ): Promise<SecurityAuditLedgerRow> {
    return this.db.prodSecurityAuditLedger.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        vaultResourceId: input.vaultResourceId,
        decisionEffect: input.decisionEffect,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly vaultResourceId?: string;
      readonly decisionEffect?: string;
    },
  ): Promise<SecurityAuditLedgerRow | null> {
    const res = await this.db.prodSecurityAuditLedger.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.vaultResourceId !== undefined ? { vaultResourceId: input.vaultResourceId } : {}),
        ...(input.decisionEffect !== undefined ? { decisionEffect: input.decisionEffect } : {}),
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
    const res = await this.db.prodSecurityAuditLedger.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F19 live Prisma repository */
export class PrismaOnboardingProgressRepository
  implements
    FeatureStateRepository<
      OnboardingProgressRow,
      { readonly templateSlug: string; readonly completionPercent: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OnboardingProgressRow | null> {
    return this.db.prodOnboardingProgress.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<OnboardingProgressRow | null> {
    return this.db.prodOnboardingProgress.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<OnboardingProgressRow[]> {
    return this.db.prodOnboardingProgress.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly templateSlug: string;
      readonly completionPercent: number;
    },
  ): Promise<OnboardingProgressRow> {
    return this.db.prodOnboardingProgress.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        templateSlug: input.templateSlug,
        completionPercent: input.completionPercent,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly templateSlug?: string;
      readonly completionPercent?: number;
    },
  ): Promise<OnboardingProgressRow | null> {
    const res = await this.db.prodOnboardingProgress.updateMany({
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
        ...(input.completionPercent !== undefined
          ? { completionPercent: input.completionPercent }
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
    const res = await this.db.prodOnboardingProgress.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F20 live Prisma repository */
export class PrismaBillingEntitlementRepository
  implements
    FeatureStateRepository<
      BillingEntitlementRow,
      { readonly planTier: string; readonly meteredUnits: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<BillingEntitlementRow | null> {
    return this.db.prodBillingEntitlement.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<BillingEntitlementRow | null> {
    return this.db.prodBillingEntitlement.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<BillingEntitlementRow[]> {
    return this.db.prodBillingEntitlement.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly planTier: string; readonly meteredUnits: number },
  ): Promise<BillingEntitlementRow> {
    return this.db.prodBillingEntitlement.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        planTier: input.planTier,
        meteredUnits: input.meteredUnits,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly planTier?: string; readonly meteredUnits?: number },
  ): Promise<BillingEntitlementRow | null> {
    const res = await this.db.prodBillingEntitlement.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.planTier !== undefined ? { planTier: input.planTier } : {}),
        ...(input.meteredUnits !== undefined ? { meteredUnits: input.meteredUnits } : {}),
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
    const res = await this.db.prodBillingEntitlement.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
