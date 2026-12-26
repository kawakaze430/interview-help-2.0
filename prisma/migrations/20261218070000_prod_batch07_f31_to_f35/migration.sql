-- Batch 7 (R06-F31 to R06-F35): Additive, idempotent PostgreSQL migration
-- Part of #5

CREATE TABLE IF NOT EXISTS "interview_help_2_0_deployment_release_meta_f31" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECONCILED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "chartVersion" TEXT NOT NULL,
  "replicaCount" INTEGER NOT NULL DEFAULT 3,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_deployment_release_meta_f31_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_deployment_release_meta_f31_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_deployment_release_meta_f31"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_deployment_release_meta_f31_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_deployment_release_meta_f31"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_installed_extensions_f32" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'INSTALLED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "pluginSlug" TEXT NOT NULL,
  "capabilityCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_installed_extensions_f32_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_installed_extensions_f32_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_installed_extensions_f32"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_installed_extensions_f32_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_installed_extensions_f32"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_i18n_override_bundles_f33" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPILED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "localeCode" TEXT NOT NULL,
  "gzipBytes" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_i18n_override_bundles_f33_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_i18n_override_bundles_f33_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_i18n_override_bundles_f33"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_i18n_override_bundles_f33_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_i18n_override_bundles_f33"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_mobile_sync_cursors_f34" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SYNCED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "deviceId" TEXT NOT NULL,
  "pendingMutations" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_mobile_sync_cursors_f34_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_mobile_sync_cursors_f34_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_mobile_sync_cursors_f34"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_mobile_sync_cursors_f34_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_mobile_sync_cursors_f34"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_autonomous_agent_runs_f35" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'EXECUTED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "agentProfile" TEXT NOT NULL,
  "stepBudget" INTEGER NOT NULL DEFAULT 8,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_autonomous_agent_runs_f35_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_agent_runs_f35_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_autonomous_agent_runs_f35"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_agent_runs_f35_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_autonomous_agent_runs_f35"("tenantId", "deletedAt", "createdAt");
