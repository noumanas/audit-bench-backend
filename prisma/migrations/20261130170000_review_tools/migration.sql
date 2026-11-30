-- AlterTable
ALTER TABLE "ReviewSettings" ADD COLUMN     "disabledTools" TEXT[] DEFAULT ARRAY[]::TEXT[];
