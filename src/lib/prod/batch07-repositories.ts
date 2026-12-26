import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface DeploymentReleaseMetaRow extends ProdStateRow {
  readonly chartVersion: string;
  readonly replicaCount: number;
}

export interface InstalledExtensionRow extends ProdStateRow {
  readonly pluginSlug: string;
  readonly capabilityCount: number;
}

export interface I18nOverrideBundleRow extends ProdStateRow {
  readonly localeCode: string;
  readonly gzipBytes: number;
}

export interface MobileSyncCursorRow extends ProdStateRow {
  readonly deviceId: string;
  readonly pendingMutations: number;
}

export interface AutonomousAgentRunRow extends ProdStateRow {
  readonly agentProfile: string;
  readonly stepBudget: number;
}

/** R06-F31 live Prisma repository */
export class PrismaDeploymentReleaseMetaRepository
  implements
    FeatureStateRepository<
      DeploymentReleaseMetaRow,
      { readonly chartVersion: string; readonly replicaCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<DeploymentReleaseMetaRow | null> {
    return this.db.prodDeploymentReleaseMeta.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<DeploymentReleaseMetaRow | null> {
    return this.db.prodDeploymentReleaseMeta.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<DeploymentReleaseMetaRow[]> {
    return this.db.prodDeploymentReleaseMeta.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly chartVersion: string; readonly replicaCount: number },
  ): Promise<DeploymentReleaseMetaRow> {
    return this.db.prodDeploymentReleaseMeta.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        chartVersion: input.chartVersion,
        replicaCount: input.replicaCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly chartVersion?: string; readonly replicaCount?: number },
  ): Promise<DeploymentReleaseMetaRow | null> {
    const res = await this.db.prodDeploymentReleaseMeta.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.chartVersion !== undefined ? { chartVersion: input.chartVersion } : {}),
        ...(input.replicaCount !== undefined ? { replicaCount: input.replicaCount } : {}),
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
    const res = await this.db.prodDeploymentReleaseMeta.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F32 live Prisma repository */
export class PrismaInstalledExtensionRepository
  implements
    FeatureStateRepository<
      InstalledExtensionRow,
      { readonly pluginSlug: string; readonly capabilityCount: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<InstalledExtensionRow | null> {
    return this.db.prodInstalledExtension.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<InstalledExtensionRow | null> {
    return this.db.prodInstalledExtension.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<InstalledExtensionRow[]> {
    return this.db.prodInstalledExtension.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly pluginSlug: string; readonly capabilityCount: number },
  ): Promise<InstalledExtensionRow> {
    return this.db.prodInstalledExtension.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        pluginSlug: input.pluginSlug,
        capabilityCount: input.capabilityCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly pluginSlug?: string; readonly capabilityCount?: number },
  ): Promise<InstalledExtensionRow | null> {
    const res = await this.db.prodInstalledExtension.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.pluginSlug !== undefined ? { pluginSlug: input.pluginSlug } : {}),
        ...(input.capabilityCount !== undefined ? { capabilityCount: input.capabilityCount } : {}),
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
    const res = await this.db.prodInstalledExtension.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F33 live Prisma repository */
export class PrismaI18nOverrideBundleRepository
  implements
    FeatureStateRepository<
      I18nOverrideBundleRow,
      { readonly localeCode: string; readonly gzipBytes: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<I18nOverrideBundleRow | null> {
    return this.db.prodI18nOverrideBundle.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<I18nOverrideBundleRow | null> {
    return this.db.prodI18nOverrideBundle.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<I18nOverrideBundleRow[]> {
    return this.db.prodI18nOverrideBundle.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly localeCode: string; readonly gzipBytes: number },
  ): Promise<I18nOverrideBundleRow> {
    return this.db.prodI18nOverrideBundle.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        localeCode: input.localeCode,
        gzipBytes: input.gzipBytes,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly localeCode?: string; readonly gzipBytes?: number },
  ): Promise<I18nOverrideBundleRow | null> {
    const res = await this.db.prodI18nOverrideBundle.updateMany({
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
        ...(input.gzipBytes !== undefined ? { gzipBytes: input.gzipBytes } : {}),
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
    const res = await this.db.prodI18nOverrideBundle.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F34 live Prisma repository */
export class PrismaMobileSyncCursorRepository
  implements
    FeatureStateRepository<
      MobileSyncCursorRow,
      { readonly deviceId: string; readonly pendingMutations: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<MobileSyncCursorRow | null> {
    return this.db.prodMobileSyncCursor.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<MobileSyncCursorRow | null> {
    return this.db.prodMobileSyncCursor.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<MobileSyncCursorRow[]> {
    return this.db.prodMobileSyncCursor.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly deviceId: string; readonly pendingMutations: number },
  ): Promise<MobileSyncCursorRow> {
    return this.db.prodMobileSyncCursor.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        deviceId: input.deviceId,
        pendingMutations: input.pendingMutations,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly deviceId?: string; readonly pendingMutations?: number },
  ): Promise<MobileSyncCursorRow | null> {
    const res = await this.db.prodMobileSyncCursor.updateMany({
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
        ...(input.pendingMutations !== undefined
          ? { pendingMutations: input.pendingMutations }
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
    const res = await this.db.prodMobileSyncCursor.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F35 live Prisma repository */
export class PrismaAutonomousAgentRunRepository
  implements
    FeatureStateRepository<
      AutonomousAgentRunRow,
      { readonly agentProfile: string; readonly stepBudget: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AutonomousAgentRunRow | null> {
    return this.db.prodAutonomousAgentRun.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AutonomousAgentRunRow | null> {
    return this.db.prodAutonomousAgentRun.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AutonomousAgentRunRow[]> {
    return this.db.prodAutonomousAgentRun.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly agentProfile: string; readonly stepBudget: number },
  ): Promise<AutonomousAgentRunRow> {
    return this.db.prodAutonomousAgentRun.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        agentProfile: input.agentProfile,
        stepBudget: input.stepBudget,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & { readonly agentProfile?: string; readonly stepBudget?: number },
  ): Promise<AutonomousAgentRunRow | null> {
    const res = await this.db.prodAutonomousAgentRun.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.agentProfile !== undefined ? { agentProfile: input.agentProfile } : {}),
        ...(input.stepBudget !== undefined ? { stepBudget: input.stepBudget } : {}),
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
    const res = await this.db.prodAutonomousAgentRun.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
