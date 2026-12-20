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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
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
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "interview_help_2_0_experiment_assignments_f25_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "interview_help_2_0_experiment_assignments_f25_tenantId_idempotencyKey_key"
  ON "interview_help_2_0_experiment_assignments_f25"("tenantId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "interview_help_2_0_experiment_assignments_f25_tenantId_deletedAt_createdAt_idx"
  ON "interview_help_2_0_experiment_assignments_f25"("tenantId", "deletedAt", "createdAt");
