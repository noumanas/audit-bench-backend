-- AlterTable
ALTER TABLE "FindingFeedback" ADD COLUMN     "comment" TEXT,
ADD COLUMN     "context" JSONB,
ADD COLUMN     "reason" TEXT;
