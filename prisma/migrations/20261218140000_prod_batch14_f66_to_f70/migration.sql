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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_bilingual_switch_drills_f70_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_bilingual_switch_drills_f70_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_bilingual_switch_drills_f70"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_bilingual_switch_drills_f70_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_bilingual_switch_drills_f70"("tenantId", "deletedAt", "createdAt");
