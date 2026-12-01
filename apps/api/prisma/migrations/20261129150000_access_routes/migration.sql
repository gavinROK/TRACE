-- CreateEnum
CREATE TYPE "InfraAccessProvider" AS ENUM ('DIRECT', 'VENYA');

-- CreateTable
CREATE TABLE "infra_access_routes" (
    "id" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "protocol" "InfraManagementProtocol" NOT NULL,
    "provider" "InfraAccessProvider" NOT NULL DEFAULT 'DIRECT',
    "endpoint" TEXT NOT NULL,
    "port" INTEGER,
    "credentialId" TEXT,
    "credentialWithheldAt" TIMESTAMP(3),
    "credentialAssignedBy" TEXT,
    "hostKeyFingerprint" TEXT,
    "hostKeyPinnedAt" TIMESTAMP(3),
    "hostKeyVerifiedBy" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "origin" TEXT NOT NULL DEFAULT 'derived',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "infra_access_routes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "infra_access_routes_environmentId_idx" ON "infra_access_routes"("environmentId");

-- CreateIndex
CREATE INDEX "infra_access_routes_credentialId_idx" ON "infra_access_routes"("credentialId");

-- CreateIndex
CREATE UNIQUE INDEX "infra_access_routes_deviceId_protocol_provider_key" ON "infra_access_routes"("deviceId", "protocol", "provider");

-- AddForeignKey
ALTER TABLE "infra_access_routes" ADD CONSTRAINT "infra_access_routes_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "infra_access_routes" ADD CONSTRAINT "infra_access_routes_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "infra_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "infra_access_routes" ADD CONSTRAINT "infra_access_routes_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "infra_credentials"("id") ON DELETE SET NULL ON UPDATE CASCADE;
