-- AlterTable
ALTER TABLE "Audit" ADD COLUMN     "withdrawn" JSONB;

-- AlterTable
ALTER TABLE "AuditCache" ADD COLUMN     "withdrawn" JSONB;

-- AlterTable
ALTER TABLE "ScanFile" ADD COLUMN     "withdrawn" JSONB;
