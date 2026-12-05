/**
 * Shared contracts used by every service, worker and simulator.
 *
 * The event envelope is deliberately small and stable. Event payloads are
 * versioned per event type; consumers must tolerate unknown fields and older
 * versions (see docs/events.md).
 */

export interface EventEnvelope<TPayload = unknown> {
  /** Globally unique event identifier. */
  id: string;
  /** Dotted event name, for example "application.fee.confirmed". */
  type: EventType;
  /** Integer schema version for the event type. */
  version: number;
  /** ISO 8601 timestamp of when the event occurred. */
  occurredAt: string;
  /** Service that produced the event. */
  producer: string;
  /** Identifier shared by every event in one business transaction. */
  correlationId: string;
  /** Identifier of the event that directly caused this one, if any. */
  causationId?: string;
  /** Event-specific body. */
  payload: TPayload;
}

export const EVENT_TYPES = [
  "application.submitted",
  "application.fee.confirmed",
  "application.fee.waived",
  "application.photo.updated",
  "objection.filed",
  "objection.resolved",
  "allocation.requested",
  "allocation.completed",
  "centre.cancelled",
  "admitcard.batch.requested",
  "admitcard.generated",
  "admitcard.reissued",
  "admitcard.invalidated",
  "sheet.uploaded",
  "sheet.corrupt",
  "sheet.review.required",
  "sheet.scored",
  "key.published",
  "key.revised",
  "rescore.requested",
  "attendance.recorded",
  "result.published",
  "result.revised",
  "notification.requested",
  "notification.sent",
  "notification.delivered",
  "notification.failed",
  "department.notification.requested",
  "department.notification.delivered",
  "merit.rebuild.requested"
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export type EventPayloads = {
  "application.submitted": {
    applicationId: string;
    applicantId: string;
    submittedAt: string;
    districtPreferences: string[];
    accessibility: "none" | "ground_floor" | "scribe";
  };
  "application.fee.confirmed": {
    applicationId: string;
    gatewayPaymentId: string;
    amountPaise: number;
    confirmedAt: string;
  };
  "application.fee.waived": {
    applicationId: string;
    reason: string;
  };
  "application.photo.updated": {
    applicationId: string;
    photoVersion: number;
  };
  "objection.filed": {
    objectionId: string;
    applicationId: string;
    questionId: number;
    shiftId: string;
    paymentId: string;
    amountPaise: number;
  };
  "objection.resolved": {
    objectionId: string;
    applicationId: string;
    upheld: boolean;
    refundId?: string;
    resolvedAt: string;
  };
  "allocation.requested": {
    runId: string;
    shiftId: string;
    reason: "initial" | "centre_cancelled" | "rerun";
    centreId?: string;
  };
  "allocation.completed": {
    runId: string;
    shiftId: string;
    assigned: number;
    unallocated: number;
    completedAt: string;
  };
  "centre.cancelled": {
    centreId: string;
    districtId: string;
    cancelledAt: string;
  };
  "admitcard.batch.requested": {
    batchId: string;
    shiftId?: string;
    priority: number;
    applicationIds?: string[];
  };
  "admitcard.generated": {
    admitCardId: string;
    applicationId: string;
    version: number;
    objectKey: string;
    qrToken: string;
    generatedAt: string;
  };
  "admitcard.reissued": {
    admitCardId: string;
    applicationId: string;
    version: number;
    reason: string;
  };
  "admitcard.invalidated": {
    admitCardId: string;
    applicationId: string;
    replacedBy: string;
    reason: string;
  };
  "sheet.uploaded": {
    sheetId: string;
    hubId: string;
    batchId: string;
    applicationId: string;
    shiftId: string;
    imageKey: string;
    checksum: string;
  };
  "sheet.corrupt": {
    sheetId: string;
    hubId: string;
    imageKey: string;
    reason: string;
  };
  "sheet.review.required": {
    sheetId: string;
    reason: "machine_unreadable" | "corrupt" | "attendance_conflict";
    priority: number;
  };
  "sheet.scored": {
    sheetId: string;
    applicationId: string;
    shiftId: string;
    keyVersionId: string;
    rawMarks: number;
    scoredAt: string;
  };
  "key.published": {
    keyVersionId: string;
    shiftId: string;
    version: number;
    publishedAt: string;
  };
  "key.revised": {
    keyVersionId: string;
    shiftId: string;
    version: number;
    previousKeyVersionId: string;
    changedQuestions: number[];
    droppedQuestions: number[];
    reason: string;
    publishedAt: string;
  };
  "rescore.requested": {
    keyVersionId: string;
    shiftId: string;
    reason: string;
    requestedAt: string;
  };
  "attendance.recorded": {
    centreId: string;
    shiftId: string;
    applicationId: string;
    present: boolean;
    receivedAt: string;
  };
  "result.published": {
    revision: number;
    publishedAt: string;
    announcedAt: string;
    candidateCount: number;
    reason: string;
  };
  "result.revised": {
    revision: number;
    previousRevision: number;
    publishedAt: string;
    reason: string;
    changedCandidates: number;
    affectedDepartmentIds: string[];
  };
  "notification.requested": {
    notificationId: string;
    applicationId: string;
    channel: "sms" | "whatsapp" | "email";
    template: string;
    revision: number;
  };
  "notification.sent": {
    notificationId: string;
    applicationId: string;
    channel: string;
    template: string;
    vendorMessageId: string;
    sentAt: string;
  };
  "notification.delivered": {
    notificationId: string;
    applicationId: string;
    channel: string;
    template: string;
    vendorMessageId: string;
    deliveredAt: string;
  };
  "notification.failed": {
    notificationId: string;
    applicationId: string;
    channel: string;
    reason: string;
    attempt: number;
    vendorMessageId?: string;
    template?: string;
  };
  "department.notification.requested": {
    notificationId: string;
    departmentId: string;
    postId: string;
    revision: number;
    selectionHash: string;
  };
  "department.notification.delivered": {
    notificationId: string;
    departmentId: string;
    deliveredAt: string;
    attempt: number;
  };
  "merit.rebuild.requested": {
    revision: number;
    reason: string;
  };
};

/** Queue names are part of the operational contract in docs/events.md. */
export const QUEUES = {
  allocation: "pariksha.allocation.jobs",
  allocationDlq: "pariksha.allocation.dlq",
  admitCard: "pariksha.admitcard.jobs",
  admitCardDlq: "pariksha.admitcard.dlq",
  scan: "pariksha.scan.jobs",
  scanDlq: "pariksha.scan.dlq",
  scoring: "pariksha.scoring.jobs",
  scoringDlq: "pariksha.scoring.dlq",
  notification: "pariksha.notification.jobs",
  notificationDlq: "pariksha.notification.dlq",
  department: "pariksha.department.jobs",
  departmentDlq: "pariksha.department.dlq",
  outbox: "pariksha.outbox"
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: boolean;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 8,
  baseDelayMs: 1_000,
  maxDelayMs: 5 * 60_000,
  jitter: true
};

export function retryDelayMs(
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY
): number {
  const exponential = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** Math.max(0, attempt - 1)
  );
  return policy.jitter ? Math.round(exponential * (0.75 + Math.random() * 0.5)) : exponential;
}

export function makeEvent<T extends EventType>(input: {
  id: string;
  type: T;
  version?: number;
  occurredAt: string;
  producer: string;
  correlationId: string;
  causationId?: string;
  payload: EventPayloads[T];
}): EventEnvelope<EventPayloads[T]> {
  return {
    id: input.id,
    type: input.type,
    version: input.version ?? 1,
    occurredAt: input.occurredAt,
    producer: input.producer,
    correlationId: input.correlationId,
    ...(input.causationId ? { causationId: input.causationId } : {}),
    payload: input.payload
  };
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ApiErrorBody {
  error: string;
  message: string;
  correlationId?: string;
  details?: unknown;
}
