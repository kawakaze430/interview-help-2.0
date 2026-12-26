-- Batch 16 (R06-F76 to R06-F80): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_culture_signal_matrices_f76" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SCORED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "companyCount" INTEGER NOT NULL DEFAULT 0,
  "topCultureScorePct" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_culture_signal_matrices_f76_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_culture_signal_matrices_f76_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_culture_signal_matrices_f76"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_culture_signal_matrices_f76_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_culture_signal_matrices_f76"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_mcp_career_coach_sessions_f77" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "exposedToolsCount" INTEGER NOT NULL DEFAULT 6,
  "scopeVerified" BOOLEAN NOT NULL DEFAULT true,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_mcp_career_coach_sessions_f77_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_mcp_career_coach_sessions_f77_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_mcp_career_coach_sessions_f77"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_mcp_career_coach_sessions_f77_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_mcp_career_coach_sessions_f77"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_readiness_index_syncs_f78" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPUTED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "readinessIndexScore" INTEGER NOT NULL DEFAULT 0,
  "optInSyncEnabled" BOOLEAN NOT NULL DEFAULT false,
  "employerLeakZero" BOOLEAN NOT NULL DEFAULT true,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_readiness_index_syncs_f78_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_readiness_index_syncs_f78_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_readiness_index_syncs_f78"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_readiness_index_syncs_f78_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_readiness_index_syncs_f78"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_open_weight_gpu_plans_f79" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECOMMENDED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "estimatedVramGb" INTEGER NOT NULL DEFAULT 0,
  "estimatedRunCostUsd" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_open_weight_gpu_plans_f79_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_open_weight_gpu_plans_f79_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_open_weight_gpu_plans_f79"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_open_weight_gpu_plans_f79_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_open_weight_gpu_plans_f79"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_autonomous_nl_executions_f80" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PLANNED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "stepCount" INTEGER NOT NULL DEFAULT 0,
  "dagAcyclicVerified" BOOLEAN NOT NULL DEFAULT true,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_autonomous_nl_executions_f80_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_nl_executions_f80_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_autonomous_nl_executions_f80"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_nl_executions_f80_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_autonomous_nl_executions_f80"("tenantId", "deletedAt", "createdAt");
