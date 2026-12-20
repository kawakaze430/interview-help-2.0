import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface RegionalShardDirectoryRow extends ProdStateRow {
  readonly homeRegion: string;
  readonly replicaRegionsCount: number;
}

export interface EcosystemFederationLinkRow extends ProdStateRow {
  readonly partnerOrgId: string;
  readonly negotiatedCapCount: number;
}

export interface WebWorkspaceSessionRow extends ProdStateRow {
  readonly workspaceSlug: string;
  readonly activeRoute: string;
}

export interface DesktopSyncStateRow extends ProdStateRow {
  readonly deviceId: string;
  readonly lastSeq: number;
}

export interface PlatformIntegrationBindingRow extends ProdStateRow {
  readonly platformId: string;
  readonly bindingStatus: string;
}

/** R06-F36 live Prisma repository */
export class PrismaRegionalShardDirectoryRepository
  implements
    FeatureStateRepository<
      RegionalShardDirectoryRow,
      { readonly homeRegion: string; readonly replicaRegionsCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<RegionalShardDirectoryRow | null> {
    return this.db.prodRegionalShardDirectory.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<RegionalShardDirectoryRow | null> {
    return this.db.prodRegionalShardDirectory.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<RegionalShardDirectoryRow[]> {
    return this.db.prodRegionalShardDirectory.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly homeRegion: string;
      readonly replicaRegionsCount: number;
    },
  ): Promise<RegionalShardDirectoryRow> {
    return this.db.prodRegionalShardDirectory.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        homeRegion: input.homeRegion,
        replicaRegionsCount: input.replicaRegionsCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly homeRegion?: string;
      readonly replicaRegionsCount?: number;
    },
  ): Promise<RegionalShardDirectoryRow | null> {
    const res = await this.db.prodRegionalShardDirectory.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.homeRegion !== undefined ? { homeRegion: input.homeRegion } : {}),
        ...(input.replicaRegionsCount !== undefined
          ? { replicaRegionsCount: input.replicaRegionsCount }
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
    const res = await this.db.prodRegionalShardDirectory.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F37 live Prisma repository */
export class PrismaEcosystemFederationLinkRepository
  implements
    FeatureStateRepository<
      EcosystemFederationLinkRow,
      { readonly partnerOrgId: string; readonly negotiatedCapCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EcosystemFederationLinkRow | null> {
    return this.db.prodEcosystemFederationLink.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<EcosystemFederationLinkRow | null> {
    return this.db.prodEcosystemFederationLink.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<EcosystemFederationLinkRow[]> {
    return this.db.prodEcosystemFederationLink.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly partnerOrgId: string;
      readonly negotiatedCapCount: number;
    },
  ): Promise<EcosystemFederationLinkRow> {
    return this.db.prodEcosystemFederationLink.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        partnerOrgId: input.partnerOrgId,
        negotiatedCapCount: input.negotiatedCapCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly partnerOrgId?: string;
      readonly negotiatedCapCount?: number;
    },
  ): Promise<EcosystemFederationLinkRow | null> {
    const res = await this.db.prodEcosystemFederationLink.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.partnerOrgId !== undefined ? { partnerOrgId: input.partnerOrgId } : {}),
        ...(input.negotiatedCapCount !== undefined
          ? { negotiatedCapCount: input.negotiatedCapCount }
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
    const res = await this.db.prodEcosystemFederationLink.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F38 live Prisma repository */
export class PrismaWebWorkspaceSessionRepository
  implements
    FeatureStateRepository<
      WebWorkspaceSessionRow,
      { readonly workspaceSlug: string; readonly activeRoute: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<WebWorkspaceSessionRow | null> {
    return this.db.prodWebWorkspaceSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<WebWorkspaceSessionRow | null> {
    return this.db.prodWebWorkspaceSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<WebWorkspaceSessionRow[]> {
    return this.db.prodWebWorkspaceSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly workspaceSlug: string; readonly activeRoute: string },
  ): Promise<WebWorkspaceSessionRow> {
    return this.db.prodWebWorkspaceSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        workspaceSlug: input.workspaceSlug,
        activeRoute: input.activeRoute,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly workspaceSlug?: string; readonly activeRoute?: string },
  ): Promise<WebWorkspaceSessionRow | null> {
    const res = await this.db.prodWebWorkspaceSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.workspaceSlug !== undefined ? { workspaceSlug: input.workspaceSlug } : {}),
        ...(input.activeRoute !== undefined ? { activeRoute: input.activeRoute } : {}),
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
    const res = await this.db.prodWebWorkspaceSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F39 live Prisma repository */
export class PrismaDesktopSyncStateRepository
  implements
    FeatureStateRepository<
      DesktopSyncStateRow,
      { readonly deviceId: string; readonly lastSeq: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<DesktopSyncStateRow | null> {
    return this.db.prodDesktopSyncState.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<DesktopSyncStateRow | null> {
    return this.db.prodDesktopSyncState.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<DesktopSyncStateRow[]> {
    return this.db.prodDesktopSyncState.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly deviceId: string; readonly lastSeq: number },
  ): Promise<DesktopSyncStateRow> {
    return this.db.prodDesktopSyncState.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        deviceId: input.deviceId,
        lastSeq: input.lastSeq,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly deviceId?: string; readonly lastSeq?: number },
  ): Promise<DesktopSyncStateRow | null> {
    const res = await this.db.prodDesktopSyncState.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
        ...(input.lastSeq !== undefined ? { lastSeq: input.lastSeq } : {}),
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
    const res = await this.db.prodDesktopSyncState.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F40 live Prisma repository */
export class PrismaPlatformIntegrationBindingRepository
  implements
    FeatureStateRepository<
      PlatformIntegrationBindingRow,
      { readonly platformId: string; readonly bindingStatus: string }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PlatformIntegrationBindingRow | null> {
    return this.db.prodPlatformIntegrationBinding.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<PlatformIntegrationBindingRow | null> {
    return this.db.prodPlatformIntegrationBinding.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<PlatformIntegrationBindingRow[]> {
    return this.db.prodPlatformIntegrationBinding.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly platformId: string; readonly bindingStatus: string },
  ): Promise<PlatformIntegrationBindingRow> {
    return this.db.prodPlatformIntegrationBinding.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        platformId: input.platformId,
        bindingStatus: input.bindingStatus,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly platformId?: string; readonly bindingStatus?: string },
  ): Promise<PlatformIntegrationBindingRow | null> {
    const res = await this.db.prodPlatformIntegrationBinding.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.platformId !== undefined ? { platformId: input.platformId } : {}),
        ...(input.bindingStatus !== undefined ? { bindingStatus: input.bindingStatus } : {}),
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
    const res = await this.db.prodPlatformIntegrationBinding.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
