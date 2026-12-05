-- A candidate notification row can be created just before the process crashes
-- and before its queue job is published. The sweeper needs a durable due time
-- so it can recover those rows without re-enqueuing every healthy message.
ALTER TABLE "notifications"
  ADD COLUMN "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

DROP INDEX IF EXISTS "notifications_status_idx";
CREATE INDEX "notifications_status_nextAttemptAt_idx"
  ON "notifications"("status", "nextAttemptAt");
