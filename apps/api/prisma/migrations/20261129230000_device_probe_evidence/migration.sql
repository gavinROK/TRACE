-- What TRACE observed about a device without credentials (which
-- management ports answered, and when). Additive; nothing is rewritten.
ALTER TABLE "infra_devices" ADD COLUMN     "probeEvidence" JSONB,
ADD COLUMN     "probedAt" TIMESTAMP(3);
