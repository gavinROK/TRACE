-- Device identity: evidence, a computed classification, and fields a
-- person confirmed. Additive; existing devices keep their category.
ALTER TYPE "InfraDeviceCategory" ADD VALUE 'SERVER';
ALTER TYPE "InfraDeviceCategory" ADD VALUE 'HYPERVISOR';
ALTER TYPE "InfraDeviceCategory" ADD VALUE 'ACCESS_POINT';
ALTER TYPE "InfraDeviceCategory" ADD VALUE 'MOBILE_DEVICE';
ALTER TYPE "InfraDeviceCategory" ADD VALUE 'IOT_DEVICE';
ALTER TYPE "InfraDeviceCategory" ADD VALUE 'UNKNOWN';

ALTER TABLE "infra_devices" ADD COLUMN     "classification" JSONB,
ADD COLUMN     "identifiedAt" TIMESTAMP(3),
ADD COLUMN     "confirmedFields" TEXT[] DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "infra_device_evidence" (
    "id" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "detail" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "infra_device_evidence_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "infra_device_evidence_deviceId_source_kind_value_key" ON "infra_device_evidence"("deviceId", "source", "kind", "value");
CREATE INDEX "infra_device_evidence_environmentId_kind_value_idx" ON "infra_device_evidence"("environmentId", "kind", "value");

ALTER TABLE "infra_device_evidence" ADD CONSTRAINT "infra_device_evidence_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "infra_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
