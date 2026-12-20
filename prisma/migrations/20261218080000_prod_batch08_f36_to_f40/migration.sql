-- Batch 8 (R06-F36 to R06-F40): Additive, idempotent PostgreSQL migration
-- Part of #5

CREATE TABLE IF NOT EXISTS "interview_help_2_0_regional_shard_directory_f36" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "homeRegion" TEXT NOT NULL,
  "replicaRegionsCount" INTEGER NOT NULL DEFAULT 2,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_regional_shard_directory_f36_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_regional_shard_directory_f36_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_regional_shard_directory_f36"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_regional_shard_directory_f36_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_regional_shard_directory_f36"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_ecosystem_federation_links_f37" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'NEGOTIATED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "partnerOrgId" TEXT NOT NULL,
  "negotiatedCapCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_ecosystem_federation_links_f37_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_ecosystem_federation_links_f37_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_ecosystem_federation_links_f37"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_ecosystem_federation_links_f37_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_ecosystem_federation_links_f37"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_web_workspace_sessions_f38" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'BOOTSTRAPPED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "workspaceSlug" TEXT NOT NULL,
  "activeRoute" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_web_workspace_sessions_f38_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_web_workspace_sessions_f38_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_web_workspace_sessions_f38"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_web_workspace_sessions_f38_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_web_workspace_sessions_f38"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_desktop_sync_state_f39" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SYNCED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "deviceId" TEXT NOT NULL,
  "lastSeq" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_desktop_sync_state_f39_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_desktop_sync_state_f39_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_desktop_sync_state_f39"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_desktop_sync_state_f39_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_desktop_sync_state_f39"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_platform_integration_bindings_f40" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'BOUND',
  "version" INTEGER NOT NULL DEFAULT 1,
  "platformId" TEXT NOT NULL,
  "bindingStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_platform_integration_bindings_f40_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_platform_integration_bindings_f40_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_platform_integration_bindings_f40"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_platform_integration_bindings_f40_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_platform_integration_bindings_f40"("tenantId", "deletedAt", "createdAt");
