-- Each candidate is assigned to exactly one of the three shifts before seats
-- are allocated. This keeps allocation, admit cards and answer sheets on the
-- same shift for a candidate.
ALTER TABLE "applications" ADD COLUMN "shiftId" TEXT;

-- Preserve existing demo data: it was all allocated to shift-1.
UPDATE "applications" SET "shiftId" = 'shift-1' WHERE "shiftId" IS NULL;

CREATE INDEX "applications_shiftId_feeStatus_idx"
  ON "applications"("shiftId", "feeStatus");
