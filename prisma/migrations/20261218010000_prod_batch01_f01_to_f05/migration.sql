-- Batch 1 (R06-F01 to R06-F05): Normalized Persistence & Immutable Usage Ledger
CREATE TABLE IF NOT EXISTS "ProdUsageLedger" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "featureCode" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "unitsConsumed" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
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
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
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
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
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
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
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
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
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
