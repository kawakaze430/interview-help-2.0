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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "interview_help_2_0_ai_routing_traces_f10_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "f10_tenant_idempotency_key"
  ON "interview_help_2_0_ai_routing_traces_f10"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "f10_tenant_deleted_created_idx"
  ON "interview_help_2_0_ai_routing_traces_f10"("tenantId", "deletedAt", "createdAt");
