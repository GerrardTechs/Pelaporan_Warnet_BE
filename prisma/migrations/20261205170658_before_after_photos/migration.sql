-- CreateEnum
CREATE TYPE "ReportStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- AlterTable
ALTER TABLE "CleaningReport" ADD COLUMN     "afterAccuracy" DOUBLE PRECISION,
ADD COLUMN     "afterDistanceM" DOUBLE PRECISION,
ADD COLUMN     "afterLat" DOUBLE PRECISION,
ADD COLUMN     "afterLng" DOUBLE PRECISION,
ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "photoAfterPath" TEXT,
ADD COLUMN     "photoAfterSha" TEXT,
ADD COLUMN     "photoBeforeSha" TEXT,
ADD COLUMN     "status" "ReportStatus" NOT NULL DEFAULT 'COMPLETED';

-- CreateIndex
CREATE INDEX "CleaningReport_userId_status_idx" ON "CleaningReport"("userId", "status");

-- CreateIndex
CREATE INDEX "CleaningReport_photoBeforeSha_idx" ON "CleaningReport"("photoBeforeSha");

-- CreateIndex
CREATE INDEX "CleaningReport_photoAfterSha_idx" ON "CleaningReport"("photoAfterSha");
