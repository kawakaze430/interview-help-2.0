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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_jargon_translator_drills_f60_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_jargon_translator_drills_f60_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_jargon_translator_drills_f60"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_jargon_translator_drills_f60_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_jargon_translator_drills_f60"("tenantId", "deletedAt", "createdAt");
