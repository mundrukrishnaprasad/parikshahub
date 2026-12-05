/**
 * Invariant checkers. The scenario runner calls these after every scenario;
 * the property tests call them after every random action sequence.
 */

import type { FeeLedgerState } from "./fees.js";
import {
  verifyAllocation,
  type AllocationCandidate,
  type AllocationCentre,
  type AllocationResult
} from "./allocation.js";
import {
  verifyAdmitCardInvariant,
  type GenerationState
} from "./admitcards.js";
import { verifyUploadInvariants, type UploadState } from "./uploads.js";
import type { PublicationState } from "./scoring.js";
import {
  verifyNotificationInvariants,
  type DepartmentState,
  type NotificationState
} from "./notifications.js";

export interface InvariantReport {
  ok: boolean;
  violations: string[];
}

export function checkFeeInvariants(ledger: FeeLedgerState): InvariantReport {
  const violations: string[] = [];
  const successfulByApplication = new Map<string, number>();
  for (const payment of ledger.payments) {
    if (payment.status === "succeeded" || payment.status === "refunded") {
      const key = `${payment.applicationId}:${payment.purpose}`;
      successfulByApplication.set(key, (successfulByApplication.get(key) ?? 0) + 1);
    }
  }
  for (const [key, count] of successfulByApplication) {
    const purpose = key.split(":")[1];
    if (purpose === "exam" && count > 1) {
      violations.push(`application ${key} has ${count} successful exam fee payments`);
    }
  }

  const refundedObjections = new Set<string>();
  for (const refund of ledger.refunds) {
    if (refundedObjections.has(refund.objectionId)) {
      violations.push(`objection ${refund.objectionId} was refunded more than once`);
    }
    refundedObjections.add(refund.objectionId);
    const payment = ledger.payments.find((candidate) => candidate.id === refund.paymentId);
    if (!payment) {
      violations.push(`refund ${refund.id} references a missing payment`);
      continue;
    }
    if (payment.applicationId !== refund.applicationId) {
      violations.push(`refund ${refund.id} references another application's payment`);
    }
    if (refund.amountPaise !== payment.amountPaise) {
      violations.push(`refund ${refund.id} does not match the payment amount`);
    }
  }

  return { ok: violations.length === 0, violations };
}

export function checkAllocationInvariants(input: {
  result: AllocationResult;
  candidates: readonly AllocationCandidate[];
  centres: readonly AllocationCentre[];
}): InvariantReport {
  return verifyAllocation(input.result, input.candidates, input.centres);
}

export function checkAdmitCardInvariants(state: GenerationState): InvariantReport {
  return verifyAdmitCardInvariant(state);
}

export function checkUploadInvariants(state: UploadState): InvariantReport {
  return verifyUploadInvariants(state);
}

export function checkResultInvariants(
  state: PublicationState,
  options: { now: string }
): InvariantReport {
  const violations: string[] = [];
  if (state.revisions.length === 0) {
    return { ok: true, violations };
  }

  const revisions = [...state.revisions].sort((a, b) => a.revision - b.revision);
  revisions.forEach((revision, index) => {
    if (revision.revision !== index + 1) {
      violations.push(`result revision numbering is not contiguous at ${revision.revision}`);
    }
    if (!revision.reason.trim()) {
      violations.push(`result revision ${revision.revision} has no reason`);
    }
    if (revision.publishedAt < state.announcedAt) {
      violations.push(`result revision ${revision.revision} was published before the announced minute`);
    }
    const seen = new Set<string>();
    const ranks = new Set<number>();
    for (const row of revision.rows) {
      if (seen.has(row.applicationId)) {
        violations.push(`revision ${revision.revision} contains duplicate candidate ${row.applicationId}`);
      }
      seen.add(row.applicationId);
      if (ranks.has(row.rank)) {
        violations.push(`revision ${revision.revision} contains duplicate rank ${row.rank}`);
      }
      ranks.add(row.rank);
      if (!row.keyVersionId || !row.normalisationVersionId || !row.sheetId) {
        violations.push(`candidate ${row.applicationId} is missing traceability fields`);
      }
    }
  });

  const current = revisions.find((revision) => revision.revision === state.currentRevision);
  if (!current) {
    violations.push("current revision does not exist");
  } else if (current.publishedAt > options.now) {
    violations.push("the current revision claims a future publication time");
  }

  return { ok: violations.length === 0, violations };
}

export function checkNotificationInvariants(
  state: NotificationState
): InvariantReport {
  return verifyNotificationInvariants(state);
}

export function checkDepartmentInvariants(state: DepartmentState): InvariantReport {
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const notification of state.notifications) {
    if (seen.has(notification.id)) {
      violations.push(`duplicate department notification ${notification.id}`);
    }
    seen.add(notification.id);
    if (!notification.signature) {
      violations.push(`department notification ${notification.id} is unsigned`);
    }
    if (notification.status === "delivered" && !notification.deliveredAt) {
      violations.push(`department notification ${notification.id} is delivered without a timestamp`);
    }
  }
  return { ok: violations.length === 0, violations };
}

export interface SystemSnapshot {
  fees?: FeeLedgerState;
  allocation?: {
    result: AllocationResult;
    candidates: readonly AllocationCandidate[];
    centres: readonly AllocationCentre[];
  };
  admitCards?: GenerationState;
  uploads?: UploadState;
  publication?: PublicationState;
  notifications?: NotificationState;
  departments?: DepartmentState;
  now: string;
}

export function checkAllInvariants(snapshot: SystemSnapshot): InvariantReport {
  const reports: InvariantReport[] = [];
  if (snapshot.fees) {
    reports.push(checkFeeInvariants(snapshot.fees));
  }
  if (snapshot.allocation) {
    reports.push(checkAllocationInvariants(snapshot.allocation));
  }
  if (snapshot.admitCards) {
    reports.push(checkAdmitCardInvariants(snapshot.admitCards));
  }
  if (snapshot.uploads) {
    reports.push(checkUploadInvariants(snapshot.uploads));
  }
  if (snapshot.publication) {
    reports.push(checkResultInvariants(snapshot.publication, { now: snapshot.now }));
  }
  if (snapshot.notifications) {
    reports.push(checkNotificationInvariants(snapshot.notifications));
  }
  if (snapshot.departments) {
    reports.push(checkDepartmentInvariants(snapshot.departments));
  }
  const violations = reports.flatMap((report) => report.violations);
  return { ok: violations.length === 0, violations };
}
