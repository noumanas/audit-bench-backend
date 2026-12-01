-- AlterTable
ALTER TABLE "ActivityLog" ADD COLUMN     "organizationId" TEXT;

-- CreateIndex
CREATE INDEX "ActivityLog_organizationId_createdAt_idx" ON "ActivityLog"("organizationId", "createdAt");

-- No backfill on purpose: which team a member was in when an older event
-- happened isn't known, and using their current team would expose history
-- from before they joined. Team audit logs show events from now on.
