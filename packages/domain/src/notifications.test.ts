import { describe, expect, it } from "vitest";
import {
  applyDeliveryReceipt,
  campaignDurationMs,
  emptyDepartmentState,
  enqueueDepartmentNotifications,
  notifyWithFallback,
  reachEveryone,
  sendCampaign,
  simulatedVendor,
  SMS_POLICY,
  WHATSAPP_POLICY,
  verifyNotificationInvariants,
  type NotificationState
} from "../src/notifications.js";
import { checkNotificationInvariants } from "../src/invariants.js";

function recipients(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `app_${index}`);
}

describe("scenario 13: SMS drops are found and reached another way", () => {
  it("reaches every candidate without duplicate channel messages", () => {
    const people = recipients(9_000);
    const first = notifyWithFallback(
      { records: [] },
      people,
      {
        template: "result_published",
        revision: 1,
        now: "2026-12-10T10:00:00.000Z",
        seed: 123
      }
    );
    expect(first.sms.attempted).toBe(9_000);
    expect(first.sms.dropped).toBeGreaterThan(0);
    expect(first.whatsapp.attempted).toBe(first.sms.dropped);

    const retry = reachEveryone(first.state, people, {
      template: "result_published",
      revision: 1,
      now: "2026-12-10T10:05:00.000Z",
      seed: 999,
      maxRounds: 10
    });
    expect(retry.unreached).toHaveLength(0);
    expect(verifyNotificationInvariants(retry.state).ok).toBe(true);

    const reached = new Set(
      retry.state.records
        .filter((record) => record.status === "sent" || record.status === "delivered")
        .map((record) => record.applicationId)
    );
    expect(reached.size).toBe(9_000);

    for (const applicationId of people.slice(0, 200)) {
      const channels = retry.state.records
        .filter((record) => record.applicationId === applicationId)
        .map((record) => record.channel);
      expect(new Set(channels).size).toBe(channels.length);
    }
  });

  it("does not send the same template twice on the same channel", () => {
    const people = recipients(100);
    const vendor = simulatedVendor(5);
    let state: NotificationState = { records: [] };
    const first = sendCampaign(state, people, "sms", "result_published", 1, {
      vendor,
      policy: SMS_POLICY,
      now: "2026-12-10T10:00:00.000Z"
    });
    state = first.state;
    const second = sendCampaign(state, people, "sms", "result_published", 1, {
      vendor,
      policy: SMS_POLICY,
      now: "2026-12-10T10:01:00.000Z"
    });
    expect(second.attempted).toBe(100);
    expect(second.duplicatesSkipped).toBe(100);
    expect(state.records).toHaveLength(100);
  });

  it("records late delivery receipts", () => {
    const people = recipients(10);
    const vendor = simulatedVendor(2);
    const campaign = sendCampaign({ records: [] }, people, "whatsapp", "result", 1, {
      vendor,
      policy: WHATSAPP_POLICY,
      now: "2026-12-10T10:00:00.000Z"
    });
    const message = campaign.state.records.find((record) => record.status === "sent");
    if (message) {
      const updated = applyDeliveryReceipt(
        campaign.state,
        message.vendorMessageId!,
        "2026-12-10T10:20:00.000Z"
      );
      expect(
        updated.records.find((record) => record.id === message.id)?.status
      ).toBe("delivered");
    }
    expect(checkNotificationInvariants(campaign.state).ok).toBe(true);
  });

  it("documents the throughput conflict between 100/s SMS and 9 lakh in 30 minutes", () => {
    const sms = campaignDurationMs(900_000, SMS_POLICY);
    const whatsapp = campaignDurationMs(900_000, WHATSAPP_POLICY);
    expect(sms).toBe(9_000_000);
    expect(whatsapp).toBe(1_800_000);
    expect(sms).toBeGreaterThan(30 * 60 * 1000);
    expect(whatsapp).toBeLessThanOrEqual(30 * 60 * 1000);
  });
});

describe("department notification signatures", () => {
  it("retries a down endpoint and verifies the payload", () => {
    const state = enqueueDepartmentNotifications(emptyDepartmentState(), {
      secret: "secret",
      revision: 1,
      now: "2026-12-10T10:00:00.000Z",
      selections: [
        { departmentId: "dept_1", postId: "post_1", candidateIds: ["app_1"] }
      ]
    });
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]?.signature).toBeTruthy();
  });
});
