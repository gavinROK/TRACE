-- AlterTable
ALTER TABLE "infra_access_routes" ADD COLUMN     "lastContactAt" TIMESTAMP(3),
ADD COLUMN     "lastContactOk" BOOLEAN,
ADD COLUMN     "lastFailureReason" TEXT,
ADD COLUMN     "lastIdentityMismatchAt" TIMESTAMP(3),
ADD COLUMN     "lastIdentityMismatchFingerprint" TEXT,
ADD COLUMN     "trustExpiresAt" TIMESTAMP(3);
