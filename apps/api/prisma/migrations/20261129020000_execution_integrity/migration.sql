-- AlterEnum
ALTER TYPE "InfraCommandStatus" ADD VALUE 'INTERRUPTED';

-- AlterTable
ALTER TABLE "ai_pending_actions" ADD COLUMN     "binding" JSONB,
ADD COLUMN     "expiresAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "infra_command_runs" ADD COLUMN     "destination" TEXT,
ADD COLUMN     "secretBearing" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "infra_command_runs_status_startedAt_idx" ON "infra_command_runs"("status", "startedAt");

-- Approvals proposed before this version carry no record of what they
-- were proposed against and no expiry. They can no longer be approved;
-- say so in the data rather than leaving them looking pending.
UPDATE "ai_pending_actions" SET "status" = 'EXPIRED' WHERE "status" = 'PENDING';
