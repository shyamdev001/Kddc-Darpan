-- Daily summary email to head office: offline screens, ads about to expire, low storage.
ALTER TABLE "AlertSettings" ADD COLUMN "dailySummary" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AlertSettings" ADD COLUMN "dailySummaryAt" TEXT NOT NULL DEFAULT '10:30';
ALTER TABLE "AlertSettings" ADD COLUMN "lastSummaryOn" TEXT;
