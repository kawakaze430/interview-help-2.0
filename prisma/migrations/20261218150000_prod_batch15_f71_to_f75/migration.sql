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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_cohort_prep_packs_f75_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_cohort_prep_packs_f75_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_cohort_prep_packs_f75"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_cohort_prep_packs_f75_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_cohort_prep_packs_f75"("tenantId", "deletedAt", "createdAt");
