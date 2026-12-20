import "server-only";

import { prisma } from "@/lib/prisma";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdStateRow,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";

export interface CultureSignalMatrixRow extends ProdStateRow {
  readonly companyCount: number;
  readonly topCultureScorePct: number;
}

export interface McpCareerCoachSessionRow extends ProdStateRow {
  readonly exposedToolsCount: number;
  readonly scopeVerified: boolean;
}

export interface ReadinessIndexSyncRow extends ProdStateRow {
  readonly readinessIndexScore: number;
  readonly optInSyncEnabled: boolean;
  readonly employerLeakZero: boolean;
}

export interface OpenWeightGpuPlanRow extends ProdStateRow {
  readonly estimatedVramGb: number;
  readonly estimatedRunCostUsd: number;
}

export interface AutonomousNlExecutionRow extends ProdStateRow {
  readonly stepCount: number;
  readonly dagAcyclicVerified: boolean;
}

/** R06-F76 live Prisma repository */
export class PrismaCultureSignalMatrixRepository
  implements
    FeatureStateRepository<
      CultureSignalMatrixRow,
      { readonly companyCount: number; readonly topCultureScorePct: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CultureSignalMatrixRow | null> {
    return this.db.prodCultureSignalMatrix.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<CultureSignalMatrixRow | null> {
    return this.db.prodCultureSignalMatrix.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<CultureSignalMatrixRow[]> {
    return this.db.prodCultureSignalMatrix.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly companyCount: number; readonly topCultureScorePct: number },
  ): Promise<CultureSignalMatrixRow> {
    return this.db.prodCultureSignalMatrix.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        companyCount: input.companyCount,
        topCultureScorePct: input.topCultureScorePct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly companyCount?: number;
      readonly topCultureScorePct?: number;
    },
  ): Promise<CultureSignalMatrixRow | null> {
    const res = await this.db.prodCultureSignalMatrix.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.companyCount !== undefined ? { companyCount: input.companyCount } : {}),
        ...(input.topCultureScorePct !== undefined
          ? { topCultureScorePct: input.topCultureScorePct }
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
    const res = await this.db.prodCultureSignalMatrix.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F77 live Prisma repository */
export class PrismaMcpCareerCoachSessionRepository
  implements
    FeatureStateRepository<
      McpCareerCoachSessionRow,
      { readonly exposedToolsCount: number; readonly scopeVerified: boolean }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<McpCareerCoachSessionRow | null> {
    return this.db.prodMcpCareerCoachSession.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<McpCareerCoachSessionRow | null> {
    return this.db.prodMcpCareerCoachSession.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<McpCareerCoachSessionRow[]> {
    return this.db.prodMcpCareerCoachSession.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly exposedToolsCount: number; readonly scopeVerified: boolean },
  ): Promise<McpCareerCoachSessionRow> {
    return this.db.prodMcpCareerCoachSession.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        exposedToolsCount: input.exposedToolsCount,
        scopeVerified: input.scopeVerified,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly exposedToolsCount?: number;
      readonly scopeVerified?: boolean;
    },
  ): Promise<McpCareerCoachSessionRow | null> {
    const res = await this.db.prodMcpCareerCoachSession.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.exposedToolsCount !== undefined
          ? { exposedToolsCount: input.exposedToolsCount }
          : {}),
        ...(input.scopeVerified !== undefined ? { scopeVerified: input.scopeVerified } : {}),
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
    const res = await this.db.prodMcpCareerCoachSession.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F78 live Prisma repository */
export class PrismaReadinessIndexSyncRepository
  implements
    FeatureStateRepository<
      ReadinessIndexSyncRow,
      {
        readonly readinessIndexScore: number;
        readonly optInSyncEnabled: boolean;
        readonly employerLeakZero: boolean;
      }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReadinessIndexSyncRow | null> {
    return this.db.prodReadinessIndexSync.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<ReadinessIndexSyncRow | null> {
    return this.db.prodReadinessIndexSync.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<ReadinessIndexSyncRow[]> {
    return this.db.prodReadinessIndexSync.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly readinessIndexScore: number;
      readonly optInSyncEnabled: boolean;
      readonly employerLeakZero: boolean;
    },
  ): Promise<ReadinessIndexSyncRow> {
    return this.db.prodReadinessIndexSync.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        readinessIndexScore: input.readinessIndexScore,
        optInSyncEnabled: input.optInSyncEnabled,
        employerLeakZero: input.employerLeakZero,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly readinessIndexScore?: number;
      readonly optInSyncEnabled?: boolean;
      readonly employerLeakZero?: boolean;
    },
  ): Promise<ReadinessIndexSyncRow | null> {
    const res = await this.db.prodReadinessIndexSync.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.readinessIndexScore !== undefined
          ? { readinessIndexScore: input.readinessIndexScore }
          : {}),
        ...(input.optInSyncEnabled !== undefined
          ? { optInSyncEnabled: input.optInSyncEnabled }
          : {}),
        ...(input.employerLeakZero !== undefined
          ? { employerLeakZero: input.employerLeakZero }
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
    const res = await this.db.prodReadinessIndexSync.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F79 live Prisma repository */
export class PrismaOpenWeightGpuPlanRepository
  implements
    FeatureStateRepository<
      OpenWeightGpuPlanRow,
      { readonly estimatedVramGb: number; readonly estimatedRunCostUsd: number }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OpenWeightGpuPlanRow | null> {
    return this.db.prodOpenWeightGpuPlan.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<OpenWeightGpuPlanRow | null> {
    return this.db.prodOpenWeightGpuPlan.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<OpenWeightGpuPlanRow[]> {
    return this.db.prodOpenWeightGpuPlan.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & {
      readonly estimatedVramGb: number;
      readonly estimatedRunCostUsd: number;
    },
  ): Promise<OpenWeightGpuPlanRow> {
    return this.db.prodOpenWeightGpuPlan.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        estimatedVramGb: input.estimatedVramGb,
        estimatedRunCostUsd: input.estimatedRunCostUsd,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly estimatedVramGb?: number;
      readonly estimatedRunCostUsd?: number;
    },
  ): Promise<OpenWeightGpuPlanRow | null> {
    const res = await this.db.prodOpenWeightGpuPlan.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.estimatedVramGb !== undefined ? { estimatedVramGb: input.estimatedVramGb } : {}),
        ...(input.estimatedRunCostUsd !== undefined
          ? { estimatedRunCostUsd: input.estimatedRunCostUsd }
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
    const res = await this.db.prodOpenWeightGpuPlan.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}

/** R06-F80 live Prisma repository */
export class PrismaAutonomousNlExecutionRepository
  implements
    FeatureStateRepository<
      AutonomousNlExecutionRow,
      { readonly stepCount: number; readonly dagAcyclicVerified: boolean }
    >
{
  constructor(private readonly db: typeof prisma = prisma) {}

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AutonomousNlExecutionRow | null> {
    return this.db.prodAutonomousNlExecution.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
  }

  findById(tenantId: string, id: string): Promise<AutonomousNlExecutionRow | null> {
    return this.db.prodAutonomousNlExecution.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
  }

  list(tenantId: string, limit = 50): Promise<AutonomousNlExecutionRow[]> {
    return this.db.prodAutonomousNlExecution.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
  }

  create(
    input: CreateStateInput & { readonly stepCount: number; readonly dagAcyclicVerified: boolean },
  ): Promise<AutonomousNlExecutionRow> {
    return this.db.prodAutonomousNlExecution.create({
      data: {
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        stepCount: input.stepCount,
        dagAcyclicVerified: input.dagAcyclicVerified,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
      },
    });
  }

  async updateWithVersion(
    input: UpdateStateInput & {
      readonly stepCount?: number;
      readonly dagAcyclicVerified?: boolean;
    },
  ): Promise<AutonomousNlExecutionRow | null> {
    const res = await this.db.prodAutonomousNlExecution.updateMany({
      where: {
        id: input.id,
        tenantId: input.tenantId,
        version: input.expectedVersion,
        deletedAt: null,
      },
      data: {
        status: input.status,
        payloadHash: input.payloadHash,
        ...(input.stepCount !== undefined ? { stepCount: input.stepCount } : {}),
        ...(input.dagAcyclicVerified !== undefined
          ? { dagAcyclicVerified: input.dagAcyclicVerified }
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
    const res = await this.db.prodAutonomousNlExecution.updateMany({
      where: { id, tenantId, deletedAt: null },
      data: { deletedAt: new Date(), status: "ARCHIVED" },
    });
    return res.count > 0;
  }
}
