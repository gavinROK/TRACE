-- Organizations own environments; people belong to organizations and
-- are given a role in each environment; programs get their own tokens.
-- Until now every signed-in user was a full operator of everything.

CREATE TYPE "OrganizationRole" AS ENUM ('OWNER', 'ADMIN', 'MEMBER');
CREATE TYPE "EnvironmentRole" AS ENUM ('VIEWER', 'OPERATOR', 'ADMIN');

CREATE TABLE "organization_members" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "OrganizationRole" NOT NULL,
    "addedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_members_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "organization_members_organizationId_userId_key" ON "organization_members"("organizationId", "userId");
CREATE INDEX "organization_members_userId_idx" ON "organization_members"("userId");
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "trace_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "trace_invites" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" "OrganizationRole" NOT NULL,
    "grants" JSONB NOT NULL DEFAULT '[]',
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "trace_invites_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "trace_invites_tokenHash_key" ON "trace_invites"("tokenHash");
CREATE INDEX "trace_invites_organizationId_idx" ON "trace_invites"("organizationId");
ALTER TABLE "trace_invites" ADD CONSTRAINT "trace_invites_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "infra_api_clients" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenPrefix" TEXT NOT NULL,
    "environmentIds" TEXT[],
    "capabilities" TEXT[],
    "expiresAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "infra_api_clients_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "infra_api_clients_tokenHash_key" ON "infra_api_clients"("tokenHash");
CREATE INDEX "infra_api_clients_organizationId_idx" ON "infra_api_clients"("organizationId");
ALTER TABLE "infra_api_clients" ADD CONSTRAINT "infra_api_clients_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "infra_environment_grants" (
    "id" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "EnvironmentRole" NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "infra_environment_grants_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "infra_environment_grants_environmentId_userId_key" ON "infra_environment_grants"("environmentId", "userId");
CREATE INDEX "infra_environment_grants_userId_idx" ON "infra_environment_grants"("userId");
ALTER TABLE "infra_environment_grants" ADD CONSTRAINT "infra_environment_grants_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "infra_environment_grants" ADD CONSTRAINT "infra_environment_grants_userId_fkey" FOREIGN KEY ("userId") REFERENCES "trace_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Every environment belongs to an organization.
ALTER TABLE "infra_environments" ADD COLUMN "organizationId" TEXT;

-- An installation that is already in use keeps working exactly as it
-- did: one organization is created, it owns every environment, and
-- every existing account (there has only ever been one) is its owner.
DO $$
DECLARE
  home_id TEXT;
  home_slug TEXT := 'home';
  attempt INT := 1;
BEGIN
  IF EXISTS (SELECT 1 FROM "infra_environments") OR EXISTS (SELECT 1 FROM "trace_users") THEN
    WHILE EXISTS (SELECT 1 FROM "organizations" WHERE "slug" = home_slug) LOOP
      attempt := attempt + 1;
      home_slug := 'home-' || attempt;
    END LOOP;
    home_id := 'org_' || md5(random()::text || clock_timestamp()::text);
    INSERT INTO "organizations" ("id", "name", "slug") VALUES (home_id, 'Home', home_slug);
    UPDATE "infra_environments" SET "organizationId" = home_id;
    INSERT INTO "organization_members" ("id", "organizationId", "userId", "role")
      SELECT 'om_' || md5(random()::text || "id"), home_id, "id", 'OWNER' FROM "trace_users";
  END IF;
END $$;

ALTER TABLE "infra_environments" ALTER COLUMN "organizationId" SET NOT NULL;
CREATE INDEX "infra_environments_organizationId_idx" ON "infra_environments"("organizationId");
ALTER TABLE "infra_environments" ADD CONSTRAINT "infra_environments_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- What happened to an organization itself (a member added, a role
-- changed, an API client created) is recorded against the organization.
ALTER TABLE "infra_audit_log_entries" ADD COLUMN "organizationId" TEXT;
CREATE INDEX "infra_audit_log_entries_organizationId_createdAt_idx" ON "infra_audit_log_entries"("organizationId", "createdAt");

-- One spelling per address, so an account is found however it is typed.
UPDATE "trace_users" SET "email" = lower(btrim("email")) WHERE "email" <> lower(btrim("email"));
