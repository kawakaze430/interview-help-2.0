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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_behavioral_red_flag_audits_f65_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_behavioral_red_flag_audits_f65_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_behavioral_red_flag_audits_f65"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_behavioral_red_flag_audits_f65_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_behavioral_red_flag_audits_f65"("tenantId", "deletedAt", "createdAt");
