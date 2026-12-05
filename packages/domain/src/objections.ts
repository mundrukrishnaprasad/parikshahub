/**
 * Answer-key objections. An objection costs INR 100, is filed once per
 * candidate and question, and is refunded exactly once when upheld.
 */

import { OBJECTION_FEE_PAISE, refundObjectionFee, type FeeLedgerState } from "./fees.js";

export type ObjectionStatus = "filed" | "upheld" | "rejected";

export interface Objection {
  id: string;
  applicationId: string;
  questionId: number;
  shiftId: string;
  paymentId: string;
  amountPaise: number;
  status: ObjectionStatus;
  filedAt: string;
  resolvedAt?: string;
  refundId?: string;
  reason?: string;
}

export interface ObjectionState {
  objections: Objection[];
}

export function emptyObjectionState(): ObjectionState {
  return { objections: [] };
}

export interface FileObjectionInput {
  objectionId: string;
  applicationId: string;
  questionId: number;
  shiftId: string;
  paymentId: string;
  paymentAmountPaise: number;
  paymentSucceeded: boolean;
  filedAt: string;
}

export type FileObjectionOutcome =
  | "accepted"
  | "duplicate"
  | "payment_required"
  | "wrong_amount";

export function fileObjection(
  state: ObjectionState,
  input: FileObjectionInput
): { state: ObjectionState; outcome: FileObjectionOutcome; objection?: Objection } {
  const existing = state.objections.find(
    (objection) =>
      objection.applicationId === input.applicationId &&
      objection.questionId === input.questionId &&
      objection.shiftId === input.shiftId
  );
  if (existing) {
    return { state, outcome: "duplicate", objection: existing };
  }
  if (!input.paymentSucceeded) {
    return { state, outcome: "payment_required" };
  }
  if (input.paymentAmountPaise !== OBJECTION_FEE_PAISE) {
    return { state, outcome: "wrong_amount" };
  }
  const objection: Objection = {
    id: input.objectionId,
    applicationId: input.applicationId,
    questionId: input.questionId,
    shiftId: input.shiftId,
    paymentId: input.paymentId,
    amountPaise: input.paymentAmountPaise,
    status: "filed",
    filedAt: input.filedAt
  };
  return {
    state: { ...state, objections: [...state.objections, objection] },
    outcome: "accepted",
    objection
  };
}

export interface ResolveObjectionResult {
  objections: ObjectionState;
  fees: FeeLedgerState;
  refundId?: string;
  outcome:
    | "upheld_refunded"
    | "upheld_already_refunded"
    | "refund_failed"
    | "rejected"
    | "not_found";
}

/**
 * Upholding an objection asks the fee ledger for a refund. The ledger uses the
 * objection id as its idempotency key, so replaying this call cannot refund
 * twice.
 */
export function resolveObjection(
  objections: ObjectionState,
  fees: FeeLedgerState,
  objectionId: string,
  upheld: boolean,
  now: string
): ResolveObjectionResult {
  const objection = objections.objections.find((item) => item.id === objectionId);
  if (!objection) {
    return { objections, fees, outcome: "not_found" };
  }
  if (objection.status === "upheld") {
    return {
      objections,
      fees,
      refundId: objection.refundId,
      outcome: "upheld_already_refunded"
    };
  }
  if (!upheld) {
    return {
      objections: {
        ...objections,
        objections: objections.objections.map((item) =>
          item.id === objectionId
            ? { ...item, status: "rejected" as const, resolvedAt: now }
            : item
        )
      },
      fees,
      outcome: "rejected"
    };
  }

  const refund = refundObjectionFee(fees, {
    applicationId: objection.applicationId,
    objectionId: objection.id,
    paymentId: objection.paymentId,
    amountPaise: objection.amountPaise,
    upheld: true,
    createdAt: now
  });

  return {
    objections: {
      ...objections,
      objections: objections.objections.map((item) =>
        item.id === objectionId
          ? {
              ...item,
              status: "upheld" as const,
              resolvedAt: now,
              refundId: refund.refundId
            }
          : item
      )
    },
    fees: refund.state,
    refundId: refund.refundId,
    outcome:
      refund.outcome === "refunded"
        ? "upheld_refunded"
        : refund.outcome === "duplicate"
          ? "upheld_already_refunded"
          : "refund_failed"
  };
}
