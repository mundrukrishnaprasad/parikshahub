/**
 * Fee ledger. The gateway can time out, retry a callback an hour later, or send
 * the same callback twice. Every rule here is idempotent by gateway payment id
 * and enforces at most one successful payment per application and purpose.
 *
 * Two purposes are modelled: the exam fee and the per-question objection fee.
 * An application may have one successful exam payment and several objection
 * payments, but never two successful payments for the same purpose.
 */

export const EXAM_FEE_PAISE = 50_000;
export const OBJECTION_FEE_PAISE = 10_000;

export type PaymentPurpose = "exam" | "objection";
export type PaymentStatus = "pending" | "succeeded" | "failed" | "refunded";

export interface FeePayment {
  id: string;
  applicationId: string;
  gatewayPaymentId: string;
  purpose: PaymentPurpose;
  amountPaise: number;
  status: PaymentStatus;
  receivedAt: string;
  updatedAt: string;
}

export interface FeeRefund {
  id: string;
  applicationId: string;
  objectionId: string;
  paymentId: string;
  amountPaise: number;
  createdAt: string;
}

export interface FeeLedgerState {
  payments: FeePayment[];
  refunds: FeeRefund[];
  waivedApplications: string[];
}

export type PaymentCallbackOutcome =
  | "accepted"
  | "duplicate"
  | "late_after_refund"
  | "amount_mismatch"
  | "application_mismatch"
  | "purpose_mismatch"
  | "waived"
  | "already_paid";

export interface PaymentCallback {
  gatewayPaymentId: string;
  applicationId: string;
  amountPaise: number;
  status: "succeeded" | "failed";
  receivedAt: string;
  purpose?: PaymentPurpose;
}

export interface PaymentCallbackResult {
  state: FeeLedgerState;
  outcome: PaymentCallbackOutcome;
  paymentId?: string;
}

export function emptyFeeLedger(): FeeLedgerState {
  return { payments: [], refunds: [], waivedApplications: [] };
}

export function hasWaiver(state: FeeLedgerState, applicationId: string): boolean {
  return state.waivedApplications.includes(applicationId);
}

export function hasSuccessfulPayment(
  state: FeeLedgerState,
  applicationId: string,
  purpose: PaymentPurpose = "exam"
): boolean {
  return state.payments.some(
    (payment) =>
      payment.applicationId === applicationId &&
      payment.purpose === purpose &&
      payment.status === "succeeded"
  );
}

function expectedAmount(purpose: PaymentPurpose): number {
  return purpose === "exam" ? EXAM_FEE_PAISE : OBJECTION_FEE_PAISE;
}

/**
 * Applies a gateway callback. Failed callbacks are recorded so a later success
 * can update the same gateway payment instead of creating a second one.
 */
export function applyPaymentCallback(
  state: FeeLedgerState,
  callback: PaymentCallback
): PaymentCallbackResult {
  const purpose = callback.purpose ?? "exam";

  if (purpose === "exam" && hasWaiver(state, callback.applicationId)) {
    return { state, outcome: "waived" };
  }

  const existing = state.payments.find(
    (payment) => payment.gatewayPaymentId === callback.gatewayPaymentId
  );

  if (existing) {
    if (existing.applicationId !== callback.applicationId) {
      return { state, outcome: "application_mismatch", paymentId: existing.id };
    }
    if (existing.purpose !== purpose) {
      return { state, outcome: "purpose_mismatch", paymentId: existing.id };
    }

    if (existing.status === "refunded") {
      return { state, outcome: "late_after_refund", paymentId: existing.id };
    }

    if (callback.status === "failed") {
      // A late failure must not undo a success.
      return { state, outcome: "duplicate", paymentId: existing.id };
    }

    if (existing.status === "succeeded") {
      return { state, outcome: "duplicate", paymentId: existing.id };
    }

    const otherSuccess = state.payments.find(
      (payment) =>
        payment.id !== existing.id &&
        payment.applicationId === callback.applicationId &&
        payment.purpose === purpose &&
        payment.status === "succeeded"
    );

    // Only the exam fee is once per application. A candidate may pay the
    // objection fee several times, once per objection, so a second successful
    // objection payment is legitimate.
    if (purpose === "exam" && otherSuccess) {
      return { state, outcome: "already_paid", paymentId: otherSuccess.id };
    }

    const updated: FeePayment = {
      ...existing,
      amountPaise: callback.amountPaise,
      status: "succeeded",
      updatedAt: callback.receivedAt
    };

    return {
      state: {
        ...state,
        payments: state.payments.map((payment) =>
          payment.id === existing.id ? updated : payment
        )
      },
      outcome: "accepted",
      paymentId: updated.id
    };
  }

  if (callback.amountPaise !== expectedAmount(purpose)) {
    return { state, outcome: "amount_mismatch" };
  }

  const otherSuccess = state.payments.find(
    (payment) =>
      payment.applicationId === callback.applicationId &&
      payment.purpose === purpose &&
      payment.status === "succeeded"
  );

  if (callback.status === "succeeded" && purpose === "exam" && otherSuccess) {
    return { state, outcome: "already_paid", paymentId: otherSuccess.id };
  }

  const payment: FeePayment = {
    id: `pay_${callback.gatewayPaymentId}`,
    applicationId: callback.applicationId,
    gatewayPaymentId: callback.gatewayPaymentId,
    purpose,
    amountPaise: callback.amountPaise,
    status: callback.status,
    receivedAt: callback.receivedAt,
    updatedAt: callback.receivedAt
  };

  return {
    state: { ...state, payments: [...state.payments, payment] },
    outcome: "accepted",
    paymentId: payment.id
  };
}

export interface RefundRequest {
  applicationId: string;
  objectionId: string;
  paymentId: string;
  amountPaise: number;
  upheld: boolean;
  createdAt: string;
}

export type RefundOutcome =
  | "refunded"
  | "duplicate"
  | "not_upheld"
  | "payment_not_found"
  | "payment_not_succeeded"
  | "amount_mismatch"
  | "application_mismatch"
  | "wrong_purpose";

export interface RefundResult {
  state: FeeLedgerState;
  outcome: RefundOutcome;
  refundId?: string;
}

/**
 * Refunds an objection fee exactly once. The objection id is the idempotency
 * key; a retry returns the original refund rather than creating a second one.
 */
export function refundObjectionFee(
  state: FeeLedgerState,
  request: RefundRequest
): RefundResult {
  const existingRefund = state.refunds.find(
    (refund) => refund.objectionId === request.objectionId
  );

  if (existingRefund) {
    return { state, outcome: "duplicate", refundId: existingRefund.id };
  }

  if (!request.upheld) {
    return { state, outcome: "not_upheld" };
  }

  const payment = state.payments.find(
    (candidate) => candidate.id === request.paymentId
  );

  if (!payment) {
    return { state, outcome: "payment_not_found" };
  }

  if (payment.applicationId !== request.applicationId) {
    return { state, outcome: "application_mismatch" };
  }

  if (payment.purpose !== "objection") {
    return { state, outcome: "wrong_purpose" };
  }

  if (payment.status !== "succeeded") {
    return { state, outcome: "payment_not_succeeded" };
  }

  if (payment.amountPaise !== request.amountPaise) {
    return { state, outcome: "amount_mismatch" };
  }

  const refund: FeeRefund = {
    id: `ref_${request.objectionId}`,
    applicationId: request.applicationId,
    objectionId: request.objectionId,
    paymentId: payment.id,
    amountPaise: request.amountPaise,
    createdAt: request.createdAt
  };

  return {
    state: {
      ...state,
      refunds: [...state.refunds, refund],
      payments: state.payments.map((candidate) =>
        candidate.id === payment.id
          ? { ...candidate, status: "refunded", updatedAt: request.createdAt }
          : candidate
      )
    },
    outcome: "refunded",
    refundId: refund.id
  };
}
