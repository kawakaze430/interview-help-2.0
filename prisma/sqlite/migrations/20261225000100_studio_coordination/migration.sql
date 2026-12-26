-- Preserve historic ledger rows, including legitimate charges for updates.
-- New charges are deduplicated per operation on a resource.
ALTER TABLE "ProdUsageLedger" ADD COLUMN "operation" TEXT;
CREATE UNIQUE INDEX "prod_metered_resource"
  ON "ProdUsageLedger" ("tenantId", "featureCode", "resourceId", "operation");

CREATE TABLE "ProdStudioScope" (
  "tenantId" TEXT NOT NULL,
  "feature" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "milliTokens" INTEGER NOT NULL DEFAULT 60000,
  "refilledAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "failures" JSONB NOT NULL DEFAULT '[]',
  "blockedUntil" DATETIME,
  PRIMARY KEY ("tenantId", "feature")
);

CREATE TABLE "ProdStudioChange" (
  "seq" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenantId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "feature" TEXT NOT NULL,
  "resourceId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "version" INTEGER,
  "keyHash" TEXT,
  "requestHash" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "prod_request_receipt" ON "ProdStudioChange" ("tenantId", "feature", "keyHash");
CREATE INDEX "prod_change_cursor" ON "ProdStudioChange" ("tenantId", "feature", "resourceId", "seq");
