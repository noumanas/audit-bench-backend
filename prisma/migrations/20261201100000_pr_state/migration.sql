-- AlterTable
ALTER TABLE "ScanJob" ADD COLUMN     "prState" TEXT,
ADD COLUMN     "prStateAt" TIMESTAMP(3);

-- Backfill pull request reviews from the snapshot taken when they were reviewed
-- (GitHub). Other PR/MR reviews start as open; webhooks and the refresh keep
-- them current from here on.
UPDATE "ScanJob"
SET "prState" = CASE
    WHEN ("prSnapshot"->>'merged')::boolean IS TRUE THEN 'merged'
    WHEN "prSnapshot"->>'state' = 'closed' THEN 'closed'
    ELSE 'open'
  END
WHERE "sourceType" IN ('github_pr', 'gitlab_mr', 'bitbucket_pr');
