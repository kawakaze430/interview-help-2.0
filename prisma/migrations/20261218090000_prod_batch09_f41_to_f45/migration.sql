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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_loop_narrative_sessions_f45_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_loop_narrative_sessions_f45_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_loop_narrative_sessions_f45"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_loop_narrative_sessions_f45_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_loop_narrative_sessions_f45"("tenantId", "deletedAt", "createdAt");
