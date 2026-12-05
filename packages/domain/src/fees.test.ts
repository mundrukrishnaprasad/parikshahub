import { describe, expect, it } from "vitest";
import {
  applyPaymentCallback,
  emptyFeeLedger,
  EXAM_FEE_PAISE,
  OBJECTION_FEE_PAISE,
  refundObjectionFee,
  type FeeLedgerState,
  type PaymentCallback
} from "../src/fees.js";
import { checkFeeInvariants } from "../src/invariants.js";
import { seededRng } from "../src/random.js";

function callback(
  overrides: Partial<PaymentCallback> = {}
): PaymentCallback {
  return {
    gatewayPaymentId: "gw_1",
    applicationId: "app_1",
    amountPaise: EXAM_FEE_PAISE,
    status: "succeeded",
    receivedAt: "2026-12-05T10:00:00.000Z",
    ...overrides
  };
}

describe("scenario 1: duplicate and late payment callbacks", () => {
  it("accepts a timed-out payment once and ignores the duplicate hour-late callback", () => {
    let state = emptyFeeLedger();
    const first = applyPaymentCallback(state, callback());
    state = first.state;
    expect(first.outcome).toBe("accepted");
    expect(state.payments).toHaveLength(1);

    const duplicate = applyPaymentCallback(
      state,
      callback({ receivedAt: "2026-12-05T11:00:00.000Z" })
    );
    state = duplicate.state;
    expect(duplicate.outcome).toBe("duplicate");
    expect(state.payments).toHaveLength(1);
    expect(checkFeeInvariants(state).ok).toBe(true);
  });

  it("updates a failed attempt to succeeded when the success callback arrives", () => {
    let state = applyPaymentCallback(
      emptyFeeLedger(),
      callback({ status: "failed" })
    ).state;
    expect(state.payments[0]?.status).toBe("failed");
    const success = applyPaymentCallback(state, callback());
    state = success.state;
    expect(success.outcome).toBe("accepted");
    expect(state.payments).toHaveLength(1);
    expect(state.payments[0]?.status).toBe("succeeded");
  });

  it("does not let a second gateway payment charge the same application", () => {
    let state = applyPaymentCallback(emptyFeeLedger(), callback()).state;
    const second = applyPaymentCallback(
      state,
      callback({ gatewayPaymentId: "gw_2" })
    );
    state = second.state;
    expect(second.outcome).toBe("already_paid");
    expect(state.payments.filter((payment) => payment.status === "succeeded")).toHaveLength(1);
  });

  it("accepts one objection payment per objection for the same application", () => {
    let state = applyPaymentCallback(
      emptyFeeLedger(),
      callback({
        gatewayPaymentId: "gw_obj_1",
        amountPaise: OBJECTION_FEE_PAISE,
        purpose: "objection"
      })
    ).state;
    const second = applyPaymentCallback(
      state,
      callback({
        gatewayPaymentId: "gw_obj_2",
        amountPaise: OBJECTION_FEE_PAISE,
        purpose: "objection"
      })
    );
    state = second.state;
    expect(second.outcome).toBe("accepted");
    expect(state.payments.filter((payment) => payment.purpose === "objection")).toHaveLength(2);
    expect(checkFeeInvariants(state).ok).toBe(true);
  });

  it("refuses an amount mismatch", () => {
    const result = applyPaymentCallback(
      emptyFeeLedger(),
      callback({ amountPaise: 49_999 })
    );
    expect(result.outcome).toBe("amount_mismatch");
    expect(result.state.payments).toHaveLength(0);
  });

  it("does not charge a waived application", () => {
    const state: FeeLedgerState = {
      ...emptyFeeLedger(),
      waivedApplications: ["app_1"]
    };
    const result = applyPaymentCallback(state, callback());
    expect(result.outcome).toBe("waived");
    expect(result.state.payments).toHaveLength(0);
  });

  it("rejects a callback after the fee was refunded", () => {
    const refundable = callback({
      gatewayPaymentId: "gw_obj",
      amountPaise: OBJECTION_FEE_PAISE,
      purpose: "objection"
    });
    let state = applyPaymentCallback(emptyFeeLedger(), refundable).state;
    const refund = refundObjectionFee(state, {
      applicationId: "app_1",
      objectionId: "obj_1",
      paymentId: state.payments[0]!.id,
      amountPaise: OBJECTION_FEE_PAISE,
      upheld: true,
      createdAt: "2026-12-05T12:00:00.000Z"
    });
    state = refund.state;
    const late = applyPaymentCallback(state, refundable);
    expect(late.outcome).toBe("late_after_refund");
    expect(late.state.payments).toHaveLength(1);
  });
});

describe("objection refunds", () => {
  it("refunds an upheld objection exactly once", () => {
    let state = applyPaymentCallback(
      emptyFeeLedger(),
      callback({
        gatewayPaymentId: "gw_obj",
        amountPaise: OBJECTION_FEE_PAISE,
        purpose: "objection"
      })
    ).state;
    const paymentId = state.payments[0]!.id;
    const first = refundObjectionFee(state, {
      applicationId: "app_1",
      objectionId: "obj_1",
      paymentId,
      amountPaise: OBJECTION_FEE_PAISE,
      upheld: true,
      createdAt: "2026-12-05T12:00:00.000Z"
    });
    state = first.state;
    expect(first.outcome).toBe("refunded");
    const second = refundObjectionFee(state, {
      applicationId: "app_1",
      objectionId: "obj_1",
      paymentId,
      amountPaise: OBJECTION_FEE_PAISE,
      upheld: true,
      createdAt: "2026-12-05T13:00:00.000Z"
    });
    expect(second.outcome).toBe("duplicate");
    expect(second.state.refunds).toHaveLength(1);
    expect(checkFeeInvariants(second.state).ok).toBe(true);
  });

  it("does not refund a rejected objection", () => {
    const state = applyPaymentCallback(
      emptyFeeLedger(),
      callback({
        gatewayPaymentId: "gw_obj",
        amountPaise: OBJECTION_FEE_PAISE,
        purpose: "objection"
      })
    ).state;
    const result = refundObjectionFee(state, {
      applicationId: "app_1",
      objectionId: "obj_1",
      paymentId: state.payments[0]!.id,
      amountPaise: OBJECTION_FEE_PAISE,
      upheld: false,
      createdAt: "2026-12-05T12:00:00.000Z"
    });
    expect(result.outcome).toBe("not_upheld");
    expect(result.state.refunds).toHaveLength(0);
  });
});

describe("invariant 1 under random callback sequences", () => {
  it("never charges an application twice", () => {
    const rng = seededRng(42);
    let state = emptyFeeLedger();
    for (let step = 0; step < 500; step += 1) {
      const applicationId = `app_${rng.int(1, 20)}`;
      const gatewayPaymentId = `gw_${rng.int(1, 30)}`;
      const result = applyPaymentCallback(state, {
        gatewayPaymentId,
        applicationId,
        amountPaise: EXAM_FEE_PAISE,
        status: rng.bool(0.8) ? "succeeded" : "failed",
        receivedAt: new Date(Date.UTC(2026, 11, 5, 10, 0, step)).toISOString()
      });
      state = result.state;
      const report = checkFeeInvariants(state);
      expect(report.ok, report.violations.join("; ")).toBe(true);
    }
  });
});
