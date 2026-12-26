-- Phase 0: Centralized Fail-Closed Production Auth, Tenant Membership & API Key Foundation
CREATE TABLE IF NOT EXISTS "ProdTenantMembership" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "roles" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,

    CONSTRAINT "ProdTenantMembership_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ProdApiKey" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "lookupHash" TEXT NOT NULL,
    "roles" JSONB NOT NULL DEFAULT '[]',
    "revokedAt" DATETIME,
    "expiresAt" DATETIME,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,

    CONSTRAINT "ProdApiKey_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProdTenantMembership_tenantId_actorId_key"
    ON "ProdTenantMembership"("tenantId", "actorId");

CREATE INDEX IF NOT EXISTS "ProdTenantMembership_tenantId_status_idx"
    ON "ProdTenantMembership"("tenantId", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "ProdApiKey_lookupHash_key"
    ON "ProdApiKey"("lookupHash");

CREATE INDEX IF NOT EXISTS "ProdApiKey_tenantId_revokedAt_idx"
    ON "ProdApiKey"("tenantId", "revokedAt");

-- Batch 1 (R06-F01 to R06-F05): Normalized Persistence & Immutable Usage Ledger
CREATE TABLE IF NOT EXISTS "ProdUsageLedger" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "featureCode" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "unitsConsumed" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProdUsageLedger_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f01_state_f01" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "version" INTEGER NOT NULL DEFAULT 1,
    "payloadJson" JSONB NOT NULL,
    "resultJson" JSONB NOT NULL,
    "auditChecksum" TEXT NOT NULL,
    "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "interview_help_2_0_core_f01_state_f01_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f02_state_f02" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "version" INTEGER NOT NULL DEFAULT 1,
    "overallScore" INTEGER NOT NULL,
    "cacheHit" BOOLEAN NOT NULL DEFAULT false,
    "payloadJson" JSONB NOT NULL,
    "resultJson" JSONB NOT NULL,
    "auditChecksum" TEXT NOT NULL,
    "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "interview_help_2_0_core_f02_state_f02_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f03_state_f03" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "version" INTEGER NOT NULL DEFAULT 1,
    "stage" TEXT NOT NULL,
    "lamportClock" INTEGER NOT NULL DEFAULT 1,
    "payloadJson" JSONB NOT NULL,
    "resultJson" JSONB NOT NULL,
    "auditChecksum" TEXT NOT NULL,
    "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "interview_help_2_0_core_f03_state_f03_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f04_state_f04" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "version" INTEGER NOT NULL DEFAULT 1,
    "totalCompAnnual" INTEGER NOT NULL,
    "confidenceScore" INTEGER NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "resultJson" JSONB NOT NULL,
    "auditChecksum" TEXT NOT NULL,
    "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "interview_help_2_0_core_f04_state_f04_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f05_state_f05" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "version" INTEGER NOT NULL DEFAULT 1,
    "companySlug" TEXT NOT NULL,
    "policyVerified" BOOLEAN NOT NULL DEFAULT true,
    "payloadJson" JSONB NOT NULL,
    "resultJson" JSONB NOT NULL,
    "auditChecksum" TEXT NOT NULL,
    "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "interview_help_2_0_core_f05_state_f05_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ProdUsageLedger_tenantId_featureCode_createdAt_idx" ON "ProdUsageLedger"("tenantId", "featureCode", "createdAt");
CREATE INDEX IF NOT EXISTS "ProdUsageLedger_tenantId_resourceId_idx" ON "ProdUsageLedger"("tenantId", "resourceId");

CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_core_f01_state_f01_tenantId_idempotencyKey_key" ON "interview_help_2_0_core_f01_state_f01"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_core_f01_state_f01_tenantId_deletedAt_createdAt_idx" ON "interview_help_2_0_core_f01_state_f01"("tenantId", "deletedAt", "createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_core_f02_state_f02_tenantId_idempotencyKey_key" ON "interview_help_2_0_core_f02_state_f02"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_core_f02_state_f02_tenantId_deletedAt_createdAt_idx" ON "interview_help_2_0_core_f02_state_f02"("tenantId", "deletedAt", "createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_core_f03_state_f03_tenantId_idempotencyKey_key" ON "interview_help_2_0_core_f03_state_f03"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_core_f03_state_f03_tenantId_deletedAt_createdAt_idx" ON "interview_help_2_0_core_f03_state_f03"("tenantId", "deletedAt", "createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_core_f04_state_f04_tenantId_idempotencyKey_key" ON "interview_help_2_0_core_f04_state_f04"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_core_f04_state_f04_tenantId_deletedAt_createdAt_idx" ON "interview_help_2_0_core_f04_state_f04"("tenantId", "deletedAt", "createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_core_f05_state_f05_tenantId_idempotencyKey_key" ON "interview_help_2_0_core_f05_state_f05"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_core_f05_state_f05_tenantId_deletedAt_createdAt_idx" ON "interview_help_2_0_core_f05_state_f05"("tenantId", "deletedAt", "createdAt");

-- Batch 2 (R06-F06 through R06-F10) additive production tables

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f06_state_f06" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "sourceDomain" TEXT NOT NULL,
  "estimatedMemoryMb" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_core_f06_state_f06_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f06_tenant_idempotency_key"
  ON "interview_help_2_0_core_f06_state_f06"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f06_tenant_deleted_created_idx"
  ON "interview_help_2_0_core_f06_state_f06"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f07_state_f07" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "conversionRateBps" INTEGER NOT NULL DEFAULT 0,
  "scheduledTriggers" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_core_f07_state_f07_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f07_tenant_idempotency_key"
  ON "interview_help_2_0_core_f07_state_f07"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f07_tenant_deleted_created_idx"
  ON "interview_help_2_0_core_f07_state_f07"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_core_f08_state_f08" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "abiVersion" TEXT NOT NULL,
  "isolateQuotaMs" INTEGER NOT NULL DEFAULT 20,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_core_f08_state_f08_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f08_tenant_idempotency_key"
  ON "interview_help_2_0_core_f08_state_f08"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f08_tenant_deleted_created_idx"
  ON "interview_help_2_0_core_f08_state_f08"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_reliability_incidents_f09" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "decision" TEXT NOT NULL,
  "zedToken" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_reliability_incidents_f09_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f09_tenant_idempotency_key"
  ON "interview_help_2_0_reliability_incidents_f09"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f09_tenant_deleted_created_idx"
  ON "interview_help_2_0_reliability_incidents_f09"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_ai_routing_traces_f10" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "selectedModel" TEXT NOT NULL,
  "dlpRedactionsCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_ai_routing_traces_f10_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f10_tenant_idempotency_key"
  ON "interview_help_2_0_ai_routing_traces_f10"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f10_tenant_deleted_created_idx"
  ON "interview_help_2_0_ai_routing_traces_f10"("tenantId", "deletedAt", "createdAt");

-- Batch 3 (R06-F11 through R06-F15) additive production tables

CREATE TABLE IF NOT EXISTS "interview_help_2_0_telemetry_slo_windows_f11" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "serviceName" TEXT NOT NULL,
  "retainedTraceCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_telemetry_slo_windows_f11_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f11_tenant_idempotency_key"
  ON "interview_help_2_0_telemetry_slo_windows_f11"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f11_tenant_deleted_created_idx"
  ON "interview_help_2_0_telemetry_slo_windows_f11"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_mcp_tool_invocations_f12" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "toolName" TEXT NOT NULL,
  "approvalStatus" TEXT NOT NULL DEFAULT 'APPROVED',
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_mcp_tool_invocations_f12_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f12_tenant_idempotency_key"
  ON "interview_help_2_0_mcp_tool_invocations_f12"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f12_tenant_deleted_created_idx"
  ON "interview_help_2_0_mcp_tool_invocations_f12"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_cloudevents_outbox_f13" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "eventType" TEXT NOT NULL,
  "dispatchAttempt" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_cloudevents_outbox_f13_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f13_tenant_idempotency_key"
  ON "interview_help_2_0_cloudevents_outbox_f13"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f13_tenant_deleted_created_idx"
  ON "interview_help_2_0_cloudevents_outbox_f13"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_search_sync_checkpoints_f14" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "indexName" TEXT NOT NULL,
  "fusedHitCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_search_sync_checkpoints_f14_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f14_tenant_idempotency_key"
  ON "interview_help_2_0_search_sync_checkpoints_f14"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f14_tenant_deleted_created_idx"
  ON "interview_help_2_0_search_sync_checkpoints_f14"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_ci_quality_snapshots_f15" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "pipelineId" TEXT NOT NULL,
  "driftCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_ci_quality_snapshots_f15_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f15_tenant_idempotency_key"
  ON "interview_help_2_0_ci_quality_snapshots_f15"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f15_tenant_deleted_created_idx"
  ON "interview_help_2_0_ci_quality_snapshots_f15"("tenantId", "deletedAt", "createdAt");

-- Batch 4 (R06-F16 to R06-F20): Additive, idempotent PostgreSQL migration
-- Part of #5

CREATE TABLE IF NOT EXISTS "interview_help_2_0_api_key_grants_f16" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "grantScope" TEXT NOT NULL,
  "contractVersion" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_api_key_grants_f16_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_api_key_grants_f16_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_api_key_grants_f16"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_api_key_grants_f16_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_api_key_grants_f16"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_storage_partition_catalog_f17" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'READY',
  "version" INTEGER NOT NULL DEFAULT 1,
  "partitionKey" TEXT NOT NULL,
  "retentionDays" INTEGER NOT NULL DEFAULT 90,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_storage_partition_catalog_f17_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_storage_partition_catalog_f17_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_storage_partition_catalog_f17"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_storage_partition_catalog_f17_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_storage_partition_catalog_f17"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_security_audit_ledger_f18" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SEALED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "vaultResourceId" TEXT NOT NULL,
  "decisionEffect" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_security_audit_ledger_f18_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_security_audit_ledger_f18_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_security_audit_ledger_f18"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_security_audit_ledger_f18_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_security_audit_ledger_f18"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_onboarding_progress_f19" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
  "version" INTEGER NOT NULL DEFAULT 1,
  "templateSlug" TEXT NOT NULL,
  "completionPercent" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_onboarding_progress_f19_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_onboarding_progress_f19_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_onboarding_progress_f19"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_onboarding_progress_f19_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_onboarding_progress_f19"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_billing_entitlements_f20" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "planTier" TEXT NOT NULL,
  "meteredUnits" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_billing_entitlements_f20_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_billing_entitlements_f20_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_billing_entitlements_f20"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_billing_entitlements_f20_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_billing_entitlements_f20"("tenantId", "deletedAt", "createdAt");

-- Batch 5 (R06-F21 to R06-F25): Additive, idempotent PostgreSQL migration
-- Part of #5

CREATE TABLE IF NOT EXISTS "interview_help_2_0_perf_benchmark_runs_f21" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "cacheNamespace" TEXT NOT NULL,
  "latencyReductionPct" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_perf_benchmark_runs_f21_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_perf_benchmark_runs_f21_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_perf_benchmark_runs_f21"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_perf_benchmark_runs_f21_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_perf_benchmark_runs_f21"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_collab_crdt_snapshots_f22" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SYNCED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "documentId" TEXT NOT NULL,
  "lamportClock" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_collab_crdt_snapshots_f22_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_collab_crdt_snapshots_f22_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_collab_crdt_snapshots_f22"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_collab_crdt_snapshots_f22_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_collab_crdt_snapshots_f22"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_report_schedules_f23" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "dashboardId" TEXT NOT NULL,
  "tokenTtlSeconds" INTEGER NOT NULL DEFAULT 300,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_report_schedules_f23_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_report_schedules_f23_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_report_schedules_f23"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_report_schedules_f23_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_report_schedules_f23"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_document_export_jobs_f24" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RENDERED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "templateKey" TEXT NOT NULL,
  "pageCount" INTEGER NOT NULL DEFAULT 1,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_document_export_jobs_f24_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_document_export_jobs_f24_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_document_export_jobs_f24"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_document_export_jobs_f24_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_document_export_jobs_f24"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_experiment_assignments_f25" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ASSIGNED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "flagKey" TEXT NOT NULL,
  "assignedVariant" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_experiment_assignments_f25_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_experiment_assignments_f25_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_experiment_assignments_f25"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_experiment_assignments_f25_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_experiment_assignments_f25"("tenantId", "deletedAt", "createdAt");

-- Batch 6 (R06-F26 to R06-F30): Additive, idempotent PostgreSQL migration
-- Part of #5

CREATE TABLE IF NOT EXISTS "interview_help_2_0_comms_delivery_log_f26" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ENQUEUED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "senderDomain" TEXT NOT NULL,
  "recipientCount" INTEGER NOT NULL DEFAULT 1,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_comms_delivery_log_f26_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_comms_delivery_log_f26_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_comms_delivery_log_f26"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_comms_delivery_log_f26_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_comms_delivery_log_f26"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_enterprise_scim_sync_f27" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SYNCED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "idpProtocol" TEXT NOT NULL,
  "syncedTupleCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_enterprise_scim_sync_f27_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_enterprise_scim_sync_f27_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_enterprise_scim_sync_f27"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_enterprise_scim_sync_f27_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_enterprise_scim_sync_f27"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_graph_sync_entities_f28" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ENRICHED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "graphNamespace" TEXT NOT NULL,
  "hopCount" INTEGER NOT NULL DEFAULT 2,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_graph_sync_entities_f28_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_graph_sync_entities_f28_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_graph_sync_entities_f28"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_graph_sync_entities_f28_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_graph_sync_entities_f28"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_audio_media_sessions_f29" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'STREAMING',
  "version" INTEGER NOT NULL DEFAULT 1,
  "localeCode" TEXT NOT NULL,
  "ttfaMs" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_audio_media_sessions_f29_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_audio_media_sessions_f29_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_audio_media_sessions_f29"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_audio_media_sessions_f29_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_audio_media_sessions_f29"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_ocr_extraction_jobs_f30" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'EXTRACTED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "ocrEngine" TEXT NOT NULL,
  "pageCount" INTEGER NOT NULL DEFAULT 1,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_ocr_extraction_jobs_f30_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_ocr_extraction_jobs_f30_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_ocr_extraction_jobs_f30"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_ocr_extraction_jobs_f30_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_ocr_extraction_jobs_f30"("tenantId", "deletedAt", "createdAt");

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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_autonomous_agent_runs_f35_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_agent_runs_f35_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_autonomous_agent_runs_f35"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_agent_runs_f35_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_autonomous_agent_runs_f35"("tenantId", "deletedAt", "createdAt");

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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_platform_integration_bindings_f40_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_platform_integration_bindings_f40_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_platform_integration_bindings_f40"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_platform_integration_bindings_f40_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_platform_integration_bindings_f40"("tenantId", "deletedAt", "createdAt");

-- Batch 9 (R06-F41 to R06-F45): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_pacing_overlay_sessions_f41" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ANALYZED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "wpm" INTEGER NOT NULL DEFAULT 0,
  "monologueAlertCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_pacing_overlay_sessions_f41_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_pacing_overlay_sessions_f41_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_pacing_overlay_sessions_f41"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_pacing_overlay_sessions_f41_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_pacing_overlay_sessions_f41"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_whiteboard_drill_sessions_f42" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CRITIQUED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "templateSlug" TEXT NOT NULL,
  "bottleneckCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_whiteboard_drill_sessions_f42_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_whiteboard_drill_sessions_f42_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_whiteboard_drill_sessions_f42"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_whiteboard_drill_sessions_f42_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_whiteboard_drill_sessions_f42"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_code_think_aloud_sessions_f43" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SCORED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "language" TEXT NOT NULL,
  "alignmentScorePct" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_code_think_aloud_sessions_f43_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_code_think_aloud_sessions_f43_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_code_think_aloud_sessions_f43"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_code_think_aloud_sessions_f43_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_code_think_aloud_sessions_f43"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_consent_disclosure_logs_f44" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'DISCLOSED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "policyMode" TEXT NOT NULL,
  "covertHooksBlocked" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_consent_disclosure_logs_f44_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_consent_disclosure_logs_f44_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_consent_disclosure_logs_f44"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_consent_disclosure_logs_f44_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_consent_disclosure_logs_f44"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_loop_narrative_sessions_f45" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'THREADED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "loopKey" TEXT NOT NULL,
  "duplicateWarningCnt" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_loop_narrative_sessions_f45_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_loop_narrative_sessions_f45_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_loop_narrative_sessions_f45"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_loop_narrative_sessions_f45_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_loop_narrative_sessions_f45"("tenantId", "deletedAt", "createdAt");

-- Batch 10 (R06-F46 to R06-F50): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_company_intel_dossiers_f46" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPILED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "companyTicker" TEXT NOT NULL,
  "citedClaimsCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_company_intel_dossiers_f46_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_company_intel_dossiers_f46_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_company_intel_dossiers_f46"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_company_intel_dossiers_f46_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_company_intel_dossiers_f46"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_stress_interrupter_sims_f47" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SIMULATED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "toneProfile" TEXT NOT NULL,
  "interruptionCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_stress_interrupter_sims_f47_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_stress_interrupter_sims_f47_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_stress_interrupter_sims_f47"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_stress_interrupter_sims_f47_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_stress_interrupter_sims_f47"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_accent_clarity_sessions_f48" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COACHED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "flaggedTermsCount" INTEGER NOT NULL DEFAULT 0,
  "clarityScorePct" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_accent_clarity_sessions_f48_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_accent_clarity_sessions_f48_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_accent_clarity_sessions_f48"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_accent_clarity_sessions_f48_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_accent_clarity_sessions_f48"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_multi_persona_panel_sessions_f49" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "panelistCount" INTEGER NOT NULL DEFAULT 3,
  "crossProbeCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_multi_persona_panel_sessions_f49_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_multi_persona_panel_sessions_f49_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_multi_persona_panel_sessions_f49"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_multi_persona_panel_sessions_f49_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_multi_persona_panel_sessions_f49"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_post_interview_memory_dumps_f50" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'EXTRACTED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "extractedQuestions" INTEGER NOT NULL DEFAULT 0,
  "identifiedGaps" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_post_interview_memory_dumps_f50_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_post_interview_memory_dumps_f50_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_post_interview_memory_dumps_f50"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_post_interview_memory_dumps_f50_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_post_interview_memory_dumps_f50"("tenantId", "deletedAt", "createdAt");

-- Batch 11 (R06-F51 to R06-F55): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_take_home_repo_reviews_f51" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'REVIEWED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "repoName" TEXT NOT NULL,
  "defenseQuestionCount" INTEGER NOT NULL DEFAULT 10,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_take_home_repo_reviews_f51_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_take_home_repo_reviews_f51_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_take_home_repo_reviews_f51"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_take_home_repo_reviews_f51_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_take_home_repo_reviews_f51"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_story_anti_repetition_guards_f52" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CLEAR',
  "version" INTEGER NOT NULL DEFAULT 1,
  "maxCosinePct" INTEGER NOT NULL DEFAULT 0,
  "nudgeTriggered" BOOLEAN NOT NULL DEFAULT false,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_story_anti_repetition_guards_f52_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_story_anti_repetition_guards_f52_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_story_anti_repetition_guards_f52"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_story_anti_repetition_guards_f52_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_story_anti_repetition_guards_f52"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_exec_ambiguity_drills_f53" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SCORED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "levelBand" TEXT NOT NULL,
  "overallScorePct" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_exec_ambiguity_drills_f53_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_exec_ambiguity_drills_f53_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_exec_ambiguity_drills_f53"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_exec_ambiguity_drills_f53_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_exec_ambiguity_drills_f53"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_comp_negotiation_roleplays_f54" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "scenarioCount" INTEGER NOT NULL DEFAULT 5,
  "targetTotalCompUsd" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_comp_negotiation_roleplays_f54_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_comp_negotiation_roleplays_f54_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_comp_negotiation_roleplays_f54"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_comp_negotiation_roleplays_f54_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_comp_negotiation_roleplays_f54"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_blind_peer_swap_matches_f55" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'MATCHED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "blindAlias" TEXT NOT NULL,
  "levelBand" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_blind_peer_swap_matches_f55_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_blind_peer_swap_matches_f55_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_blind_peer_swap_matches_f55"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_blind_peer_swap_matches_f55_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_blind_peer_swap_matches_f55"("tenantId", "deletedAt", "createdAt");

-- Batch 12 (R06-F56 to R06-F60): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_weak_spot_schedules_f56" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SCHEDULED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "autoRequeuedCount" INTEGER NOT NULL DEFAULT 0,
  "totalDrillsCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_weak_spot_schedules_f56_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_weak_spot_schedules_f56_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_weak_spot_schedules_f56"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_weak_spot_schedules_f56_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_weak_spot_schedules_f56"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_domain_case_study_sims_f57" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "verticalPack" TEXT NOT NULL,
  "packCatalogCount" INTEGER NOT NULL DEFAULT 15,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_domain_case_study_sims_f57_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_domain_case_study_sims_f57_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_domain_case_study_sims_f57"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_domain_case_study_sims_f57_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_domain_case_study_sims_f57"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_pre_call_grounding_sessions_f58" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'GROUNDED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "durationSec" INTEGER NOT NULL DEFAULT 90,
  "calmReadinessPct" INTEGER NOT NULL DEFAULT 100,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_pre_call_grounding_sessions_f58_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_pre_call_grounding_sessions_f58_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_pre_call_grounding_sessions_f58"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_pre_call_grounding_sessions_f58_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_pre_call_grounding_sessions_f58"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_project_knowledge_graphs_f59" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'INDEXED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "nodeCount" INTEGER NOT NULL DEFAULT 0,
  "twoHopMatchesCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_project_knowledge_graphs_f59_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_project_knowledge_graphs_f59_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_project_knowledge_graphs_f59"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_project_knowledge_graphs_f59_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_project_knowledge_graphs_f59"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_jargon_translator_drills_f60" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SCORED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "audiencePersona" TEXT NOT NULL,
  "clarityScore1To5" INTEGER NOT NULL DEFAULT 3,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_jargon_translator_drills_f60_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_jargon_translator_drills_f60_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_jargon_translator_drills_f60"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_jargon_translator_drills_f60_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_jargon_translator_drills_f60"("tenantId", "deletedAt", "createdAt");

-- Batch 13 (R06-F61 to R06-F65): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_offline_commute_drills_f61" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SYNCED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "durationMin" INTEGER NOT NULL DEFAULT 30,
  "queuedPromptsCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_offline_commute_drills_f61_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_offline_commute_drills_f61_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_offline_commute_drills_f61"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_offline_commute_drills_f61_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_offline_commute_drills_f61"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_thank_you_followup_drafts_f62" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'DRAFTED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "clicheCount" INTEGER NOT NULL DEFAULT 0,
  "lineCount" INTEGER NOT NULL DEFAULT 3,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_thank_you_followup_drafts_f62_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_thank_you_followup_drafts_f62_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_thank_you_followup_drafts_f62"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_thank_you_followup_drafts_f62_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_thank_you_followup_drafts_f62"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_code_grill_sessions_f63" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'READY',
  "version" INTEGER NOT NULL DEFAULT 1,
  "repoName" TEXT NOT NULL,
  "questionCount" INTEGER NOT NULL DEFAULT 15,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_code_grill_sessions_f63_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_code_grill_sessions_f63_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_code_grill_sessions_f63"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_code_grill_sessions_f63_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_code_grill_sessions_f63"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_pipeline_leverage_plans_f64" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PLANNED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "activeLoopsCount" INTEGER NOT NULL DEFAULT 0,
  "collisionCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_pipeline_leverage_plans_f64_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_pipeline_leverage_plans_f64_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_pipeline_leverage_plans_f64"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_pipeline_leverage_plans_f64_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_pipeline_leverage_plans_f64"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_behavioral_red_flag_audits_f65" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ANALYZED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "flaggedCount" INTEGER NOT NULL DEFAULT 0,
  "iToWeRatioPct" INTEGER NOT NULL DEFAULT 50,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_behavioral_red_flag_audits_f65_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_behavioral_red_flag_audits_f65_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_behavioral_red_flag_audits_f65"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_behavioral_red_flag_audits_f65_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_behavioral_red_flag_audits_f65"("tenantId", "deletedAt", "createdAt");

-- Batch 14 (R06-F66 to R06-F70): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_eye_contact_framing_checks_f66" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PASSED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "eyeContactScorePct" INTEGER NOT NULL DEFAULT 0,
  "uploadedVideoBytes" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_eye_contact_framing_checks_f66_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_eye_contact_framing_checks_f66_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_eye_contact_framing_checks_f66"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_eye_contact_framing_checks_f66_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_eye_contact_framing_checks_f66"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_adaptive_prep_plans_f67" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "horizonDays" INTEGER NOT NULL DEFAULT 14,
  "scheduledDaysCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_adaptive_prep_plans_f67_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_adaptive_prep_plans_f67_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_adaptive_prep_plans_f67"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_adaptive_prep_plans_f67_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_adaptive_prep_plans_f67"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_reference_brief_packs_f68" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'READY',
  "version" INTEGER NOT NULL DEFAULT 1,
  "referenceCount" INTEGER NOT NULL DEFAULT 0,
  "talkingPointsCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_reference_brief_packs_f68_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_reference_brief_packs_f68_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_reference_brief_packs_f68"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_reference_brief_packs_f68_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_reference_brief_packs_f68"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_rejection_autopsies_f69" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'DIAGNOSED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "linkedGapsCount" INTEGER NOT NULL DEFAULT 0,
  "recoveryDrillsCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_rejection_autopsies_f69_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_rejection_autopsies_f69_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_rejection_autopsies_f69"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_rejection_autopsies_f69_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_rejection_autopsies_f69"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_bilingual_switch_drills_f70" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'COMPLETED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "primaryLocale" TEXT NOT NULL DEFAULT 'en-US',
  "secondaryLocale" TEXT NOT NULL DEFAULT 'hi-IN',
  "switchLatencyMs" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_bilingual_switch_drills_f70_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_bilingual_switch_drills_f70_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_bilingual_switch_drills_f70"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_bilingual_switch_drills_f70_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_bilingual_switch_drills_f70"("tenantId", "deletedAt", "createdAt");

-- Batch 15 (R06-F71 to R06-F75): Additive, idempotent PostgreSQL migration
-- Part of #6

CREATE TABLE IF NOT EXISTS "interview_help_2_0_career_pivot_reframes_f71" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'READY',
  "version" INTEGER NOT NULL DEFAULT 1,
  "pivotQaCount" INTEGER NOT NULL DEFAULT 0,
  "pitchWordCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_career_pivot_reframes_f71_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_career_pivot_reframes_f71_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_career_pivot_reframes_f71"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_career_pivot_reframes_f71_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_career_pivot_reframes_f71"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_consent_quick_cards_f72" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PINNED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "matchedCardCount" INTEGER NOT NULL DEFAULT 0,
  "lookupLatencyMs" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_consent_quick_cards_f72_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_consent_quick_cards_f72_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_consent_quick_cards_f72"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_consent_quick_cards_f72_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_consent_quick_cards_f72"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_async_video_booths_f73" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SCORED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "prepSeconds" INTEGER NOT NULL DEFAULT 30,
  "recordSeconds" INTEGER NOT NULL DEFAULT 120,
  "rubricScorePct" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_async_video_booths_f73_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_async_video_booths_f73_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_async_video_booths_f73"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_async_video_booths_f73_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_async_video_booths_f73"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_e2ee_interview_vaults_f74" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SEALED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "plaintextStoredBytes" INTEGER NOT NULL DEFAULT 0,
  "cryptoShredded" BOOLEAN NOT NULL DEFAULT false,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_e2ee_interview_vaults_f74_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_e2ee_interview_vaults_f74_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_e2ee_interview_vaults_f74"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_e2ee_interview_vaults_f74_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_e2ee_interview_vaults_f74"("tenantId", "deletedAt", "createdAt");

CREATE TABLE IF NOT EXISTS "interview_help_2_0_cohort_prep_packs_f75" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'IMPORTED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "packSignatureValid" BOOLEAN NOT NULL DEFAULT true,
  "adminReadBlocked" BOOLEAN NOT NULL DEFAULT true,
  "payloadJson" JSONB NOT NULL,
  "resultJson" JSONB NOT NULL,
  "auditChecksum" TEXT NOT NULL,
  "degradedFallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_cohort_prep_packs_f75_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_cohort_prep_packs_f75_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_cohort_prep_packs_f75"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_cohort_prep_packs_f75_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_cohort_prep_packs_f75"("tenantId", "deletedAt", "createdAt");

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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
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
  "deletedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "interview_help_2_0_autonomous_nl_executions_f80_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_nl_executions_f80_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_autonomous_nl_executions_f80"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_autonomous_nl_executions_f80_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_autonomous_nl_executions_f80"("tenantId", "deletedAt", "createdAt");
