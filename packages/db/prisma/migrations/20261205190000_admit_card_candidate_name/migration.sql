-- The QR verification and the PDF download must not read the applications
-- table. The card carries the candidate name it was issued with.
ALTER TABLE "admit_cards" ADD COLUMN "candidateName" TEXT NOT NULL DEFAULT '';
