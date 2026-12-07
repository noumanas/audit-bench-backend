-- CreateTable
CREATE TABLE "DynamicScanRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "createdById" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "targetHostname" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "stoppedBecause" TEXT,
    "objective" TEXT,
    "provider" TEXT,
    "summary" TEXT,
    "candidateCount" INTEGER NOT NULL DEFAULT 0,
    "findings" JSONB,
    "comment" TEXT,
    "checkConclusion" TEXT,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "DynamicScanRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DynamicScanRun_createdById_idx" ON "DynamicScanRun"("createdById");

-- CreateIndex
CREATE INDEX "DynamicScanRun_organizationId_idx" ON "DynamicScanRun"("organizationId");

-- AddForeignKey
ALTER TABLE "DynamicScanRun" ADD CONSTRAINT "DynamicScanRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DynamicScanRun" ADD CONSTRAINT "DynamicScanRun_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
