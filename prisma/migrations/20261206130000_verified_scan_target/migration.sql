-- CreateTable
CREATE TABLE "VerifiedScanTarget" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "createdById" TEXT NOT NULL,
    "ownerScope" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "method" TEXT NOT NULL DEFAULT 'dns_txt',
    "challengeToken" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "allowlistPaths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "verifiedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VerifiedScanTarget_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VerifiedScanTarget_createdById_idx" ON "VerifiedScanTarget"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "VerifiedScanTarget_ownerScope_hostname_key" ON "VerifiedScanTarget"("ownerScope", "hostname");

-- AddForeignKey
ALTER TABLE "VerifiedScanTarget" ADD CONSTRAINT "VerifiedScanTarget_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerifiedScanTarget" ADD CONSTRAINT "VerifiedScanTarget_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
