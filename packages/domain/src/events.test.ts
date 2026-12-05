import { describe, expect, it } from "vitest";
import {
  dispatchTolerantly,
  eventEnvelopeToVersioned,
  readResultPublished,
  upcastEvent,
  type ConsumerRegistry
} from "../src/events.js";
import { makeEvent } from "@parikshahub/shared";

describe("scenario 17: old and new event versions run side by side", () => {
  it("upcasts a version 1 result.published event for a new consumer", () => {
    const upgraded = upcastEvent({
      type: "result.published",
      version: 1,
      payload: {
        revision: 1,
        publishedAt: "2026-12-10T10:00:00.000Z",
        announcedAt: "2026-12-10T10:00:00.000Z",
        candidateCount: 900_000
      }
    });
    expect(upgraded.version).toBe(2);
    expect(upgraded.payload.reason).toBe("initial publication");
  });

  it("lets an old consumer read a newer event with extra fields", () => {
    const read = readResultPublished({
      type: "result.published",
      version: 2,
      payload: {
        revision: 2,
        publishedAt: "2026-12-11T10:00:00.000Z",
        announcedAt: "2026-12-10T10:00:00.000Z",
        candidateCount: 900_000,
        reason: "Corrected normalisation",
        futureField: "ignored"
      }
    });
    expect(read.revision).toBe(2);
    expect(read.reason).toBe("Corrected normalisation");
  });

  it("keeps old and new consumers isolated from each other's failures", () => {
    const received: string[] = [];
    const consumers: ConsumerRegistry[] = [
      { handle: () => received.push("old") },
      {
        handle: () => {
          throw new Error("new consumer bug");
        }
      },
      { handle: () => received.push("new") }
    ];
    const result = dispatchTolerantly(
      {
        type: "application.submitted",
        version: 1,
        payload: {
          applicationId: "app_1",
          applicantId: "user_1",
          submittedAt: "2026-12-05T10:00:00.000Z",
          districtPreferences: ["d1", "d2", "d3"]
        }
      },
      consumers
    );
    expect(received).toEqual(["old", "new"]);
    expect(result.failures).toHaveLength(1);
    expect(result.delivered).toBe(2);
  });

  it("preserves the envelope when converting to the versioned form", () => {
    const envelope = makeEvent({
      id: "evt_1",
      type: "application.submitted",
      occurredAt: "2026-12-05T10:00:00.000Z",
      producer: "applications",
      correlationId: "corr_1",
      payload: {
        applicationId: "app_1",
        applicantId: "user_1",
        submittedAt: "2026-12-05T10:00:00.000Z",
        districtPreferences: ["d1"],
        accessibility: "none"
      }
    });
    const versioned = eventEnvelopeToVersioned(envelope);
    expect(versioned.type).toBe("application.submitted");
    expect(versioned.payload.applicationId).toBe("app_1");
  });
});
