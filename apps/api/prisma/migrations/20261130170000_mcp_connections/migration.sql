-- MCP connections (ADR 0016): an API client can be set up by a single-use
-- setup code instead of a token shown to a person. Additive: existing
-- clients are "api" clients and keep working unchanged.
ALTER TABLE "infra_api_clients"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'api',
  ADD COLUMN "clientType" TEXT,
  ADD COLUMN "setupCodeHash" TEXT,
  ADD COLUMN "setupCodeExpiresAt" TIMESTAMP(3),
  ADD COLUMN "lifetimeDays" INTEGER,
  ADD COLUMN "enrolledAt" TIMESTAMP(3),
  ADD COLUMN "lastSeenAt" TIMESTAMP(3),
  ADD COLUMN "lastSeenVersion" TEXT;

CREATE UNIQUE INDEX "infra_api_clients_setupCodeHash_key" ON "infra_api_clients"("setupCodeHash");
