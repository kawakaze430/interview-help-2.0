-- Phase 0: Centralized Fail-Closed Production Auth, Tenant Membership & API Key Foundation
CREATE TABLE IF NOT EXISTS "ProdTenantMembership" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "roles" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProdTenantMembership_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ProdApiKey" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "lookupHash" TEXT NOT NULL,
    "roles" JSONB NOT NULL DEFAULT '[]',
    "revokedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProdApiKey_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProdTenantMembership_tenantId_actorId_key"
    ON "ProdTenantMembership"("tenantId", "actorId");

CREATE INDEX IF NOT EXISTS "ProdTenantMembership_tenantId_status_idx"
    ON "ProdTenantMembership"("tenantId", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "ProdApiKey_lookupHash_key"
    ON "ProdApiKey"("lookupHash");

CREATE INDEX IF NOT EXISTS "ProdApiKey_tenantId_revokedAt_idx"
    ON "ProdApiKey"("tenantId", "revokedAt");
