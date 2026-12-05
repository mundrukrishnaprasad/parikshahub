-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "departmentId" TEXT,
    "centreId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "applications" (
    "id" TEXT NOT NULL,
    "applicantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "dateOfBirth" TIMESTAMP(3) NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'general',
    "districtPreferences" JSONB NOT NULL,
    "accessibility" TEXT NOT NULL DEFAULT 'none',
    "photoVersion" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'submitted',
    "feeStatus" TEXT NOT NULL DEFAULT 'pending',
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_payments" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "gatewayPaymentId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'exam',
    "amountPaise" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fee_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_refunds" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "objectionId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fee_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_waivers" (
    "applicationId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fee_waivers_pkey" PRIMARY KEY ("applicationId")
);

-- CreateTable
CREATE TABLE "objections" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "questionId" INTEGER NOT NULL,
    "shiftId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'filed',
    "filedAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "refundId" TEXT,
    "reason" TEXT,

    CONSTRAINT "objections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shifts" (
    "id" TEXT NOT NULL,
    "paperCode" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "centres" (
    "id" TEXT NOT NULL,
    "districtId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "seats" INTEGER NOT NULL,
    "accessibleSeats" INTEGER NOT NULL,
    "scribeSeats" INTEGER NOT NULL,
    "cancelled" BOOLEAN NOT NULL DEFAULT false,
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "centres_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "allocation_runs" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "assigned" INTEGER NOT NULL,
    "unallocated" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allocation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "allocations" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "districtId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "seatNumber" INTEGER NOT NULL,
    "preferenceRank" INTEGER NOT NULL,
    "accessibility" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admit_cards" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "districtId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "photoVersion" INTEGER NOT NULL,
    "objectKey" TEXT,
    "qrToken" TEXT NOT NULL,
    "accessibility" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3),
    "invalidatedAt" TIMESTAMP(3),
    "replacedBy" TEXT,

    CONSTRAINT "admit_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admit_card_jobs" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "priority" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admit_card_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "upload_batches" (
    "id" TEXT NOT NULL,
    "hubId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "total" INTEGER NOT NULL,
    "receivedIndices" JSONB NOT NULL,
    "sheetIds" JSONB NOT NULL,
    "duplicateSheetIds" JSONB NOT NULL,
    "corruptSheetIds" JSONB NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "upload_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sheets" (
    "id" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "hubId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "imageKey" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "answers" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "reviewReason" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "scoredAt" TIMESTAMP(3),

    CONSTRAINT "sheets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "answer_keys" (
    "id" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "questions" JSONB NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT,

    CONSTRAINT "answer_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scores" (
    "id" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "correct" INTEGER NOT NULL,
    "wrong" INTEGER NOT NULL,
    "blank" INTEGER NOT NULL,
    "dropped" INTEGER NOT NULL,
    "rawMarks" DOUBLE PRECISION NOT NULL,
    "keyVersionId" TEXT NOT NULL,
    "sheetImageKey" TEXT NOT NULL,
    "scoredAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "normalisations" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "shiftStatistics" JSONB NOT NULL,
    "overallMean" DOUBLE PRECISION NOT NULL,
    "overallStandardDeviation" DOUBLE PRECISION NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL,
    "keyVersionIds" JSONB NOT NULL,
    "reason" TEXT,

    CONSTRAINT "normalisations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "result_revisions" (
    "id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "announcedAt" TIMESTAMP(3) NOT NULL,
    "normalisationId" TEXT NOT NULL,
    "keyVersionIds" JSONB NOT NULL,
    "candidateCount" INTEGER NOT NULL,

    CONSTRAINT "result_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "result_rows" (
    "id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "applicationId" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "normalisedMarks" DOUBLE PRECISION NOT NULL,
    "rawMarks" DOUBLE PRECISION NOT NULL,
    "wrong" INTEGER NOT NULL,
    "dateOfBirth" TIMESTAMP(3) NOT NULL,
    "shiftId" TEXT NOT NULL,
    "keyVersionId" TEXT NOT NULL,
    "normalisationVersionId" TEXT NOT NULL,

    CONSTRAINT "result_rows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "template" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "vendorMessageId" TEXT,
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "failureReason" TEXT,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "departments" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "endpointUrl" TEXT NOT NULL,
    "signingSecret" TEXT NOT NULL,

    CONSTRAINT "departments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "posts" (
    "id" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "vacancyCount" INTEGER NOT NULL,

    CONSTRAINT "posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "department_notifications" (
    "id" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "selectionHash" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "deliveredAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "department_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance" (
    "id" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "present" BOOLEAN NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "attendance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "correlationId" TEXT NOT NULL,
    "causationId" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbox_events" (
    "id" TEXT NOT NULL,
    "consumer" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "correlationId" TEXT NOT NULL,
    "actorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_clock" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "currentTime" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "system_clock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scenario_runs" (
    "id" TEXT NOT NULL,
    "scenario" TEXT NOT NULL,
    "seed" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "result" JSONB,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "scenario_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "applications_applicantId_key" ON "applications"("applicantId");

-- CreateIndex
CREATE INDEX "applications_status_idx" ON "applications"("status");

-- CreateIndex
CREATE INDEX "applications_feeStatus_idx" ON "applications"("feeStatus");

-- CreateIndex
CREATE UNIQUE INDEX "fee_payments_gatewayPaymentId_key" ON "fee_payments"("gatewayPaymentId");

-- CreateIndex
CREATE INDEX "fee_payments_applicationId_purpose_status_idx" ON "fee_payments"("applicationId", "purpose", "status");

-- CreateIndex
CREATE UNIQUE INDEX "fee_refunds_objectionId_key" ON "fee_refunds"("objectionId");

-- CreateIndex
CREATE INDEX "fee_refunds_applicationId_idx" ON "fee_refunds"("applicationId");

-- CreateIndex
CREATE INDEX "objections_status_idx" ON "objections"("status");

-- CreateIndex
CREATE UNIQUE INDEX "objections_applicationId_questionId_shiftId_key" ON "objections"("applicationId", "questionId", "shiftId");

-- CreateIndex
CREATE INDEX "centres_districtId_idx" ON "centres"("districtId");

-- CreateIndex
CREATE UNIQUE INDEX "allocation_runs_runId_key" ON "allocation_runs"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "allocations_applicationId_key" ON "allocations"("applicationId");

-- CreateIndex
CREATE INDEX "allocations_centreId_idx" ON "allocations"("centreId");

-- CreateIndex
CREATE INDEX "allocations_shiftId_idx" ON "allocations"("shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "allocations_centreId_shiftId_seatNumber_key" ON "allocations"("centreId", "shiftId", "seatNumber");

-- CreateIndex
CREATE INDEX "admit_cards_applicationId_status_idx" ON "admit_cards"("applicationId", "status");

-- CreateIndex
CREATE INDEX "admit_cards_status_idx" ON "admit_cards"("status");

-- CreateIndex
CREATE UNIQUE INDEX "admit_cards_applicationId_version_key" ON "admit_cards"("applicationId", "version");

-- CreateIndex
CREATE INDEX "admit_card_jobs_status_priority_idx" ON "admit_card_jobs"("status", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "admit_card_jobs_applicationId_version_key" ON "admit_card_jobs"("applicationId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "upload_batches_hubId_batchId_key" ON "upload_batches"("hubId", "batchId");

-- CreateIndex
CREATE UNIQUE INDEX "sheets_sheetId_key" ON "sheets"("sheetId");

-- CreateIndex
CREATE INDEX "sheets_status_idx" ON "sheets"("status");

-- CreateIndex
CREATE INDEX "sheets_shiftId_idx" ON "sheets"("shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "answer_keys_shiftId_version_key" ON "answer_keys"("shiftId", "version");

-- CreateIndex
CREATE INDEX "scores_shiftId_idx" ON "scores"("shiftId");

-- CreateIndex
CREATE INDEX "scores_applicationId_idx" ON "scores"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "scores_sheetId_keyVersionId_key" ON "scores"("sheetId", "keyVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "normalisations_version_key" ON "normalisations"("version");

-- CreateIndex
CREATE UNIQUE INDEX "result_revisions_revision_key" ON "result_revisions"("revision");

-- CreateIndex
CREATE INDEX "result_rows_applicationId_idx" ON "result_rows"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "result_rows_revision_applicationId_key" ON "result_rows"("revision", "applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "result_rows_revision_rank_key" ON "result_rows"("revision", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_dedupeKey_key" ON "notifications"("dedupeKey");

-- CreateIndex
CREATE INDEX "notifications_applicationId_template_idx" ON "notifications"("applicationId", "template");

-- CreateIndex
CREATE INDEX "notifications_status_idx" ON "notifications"("status");

-- CreateIndex
CREATE INDEX "department_notifications_status_nextAttemptAt_idx" ON "department_notifications"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "department_notifications_departmentId_postId_revision_key" ON "department_notifications"("departmentId", "postId", "revision");

-- CreateIndex
CREATE INDEX "attendance_centreId_shiftId_idx" ON "attendance"("centreId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_applicationId_shiftId_key" ON "attendance"("applicationId", "shiftId");

-- CreateIndex
CREATE INDEX "outbox_events_status_nextAttemptAt_idx" ON "outbox_events"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "inbox_events_consumer_eventId_key" ON "inbox_events"("consumer", "eventId");

-- CreateIndex
CREATE INDEX "audit_logs_entity_entityId_idx" ON "audit_logs"("entity", "entityId");

-- AddForeignKey
ALTER TABLE "fee_payments" ADD CONSTRAINT "fee_payments_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_refunds" ADD CONSTRAINT "fee_refunds_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_refunds" ADD CONSTRAINT "fee_refunds_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "fee_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_waivers" ADD CONSTRAINT "fee_waivers_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "objections" ADD CONSTRAINT "objections_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_centreId_fkey" FOREIGN KEY ("centreId") REFERENCES "centres"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admit_cards" ADD CONSTRAINT "admit_cards_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admit_cards" ADD CONSTRAINT "admit_cards_centreId_fkey" FOREIGN KEY ("centreId") REFERENCES "centres"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sheets" ADD CONSTRAINT "sheets_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scores" ADD CONSTRAINT "scores_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "sheets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scores" ADD CONSTRAINT "scores_keyVersionId_fkey" FOREIGN KEY ("keyVersionId") REFERENCES "answer_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "result_rows" ADD CONSTRAINT "result_rows_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "result_rows" ADD CONSTRAINT "result_rows_revision_fkey" FOREIGN KEY ("revision") REFERENCES "result_revisions"("revision") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "posts" ADD CONSTRAINT "posts_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "department_notifications" ADD CONSTRAINT "department_notifications_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "department_notifications" ADD CONSTRAINT "department_notifications_postId_fkey" FOREIGN KEY ("postId") REFERENCES "posts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
