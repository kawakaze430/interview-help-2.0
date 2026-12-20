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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_blind_peer_swap_matches_f55_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_blind_peer_swap_matches_f55_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_blind_peer_swap_matches_f55"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_blind_peer_swap_matches_f55_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_blind_peer_swap_matches_f55"("tenantId", "deletedAt", "createdAt");
