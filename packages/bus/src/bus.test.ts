import { describe, expect, it } from "vitest";
import {
  InMemoryBus,
  dispatchOutbox,
  makeJob,
  withInbox,
  withCorrelation,
  currentCorrelationId,
  type InboxRepository,
  type OutboxRecord,
  type OutboxRepository
} from "../src/index.js";
import { makeEvent } from "@parikshahub/shared";

describe("in-memory bus", () => {
  it("publishes events to matching subscribers", async () => {
    const bus = new InMemoryBus();
    const received: string[] = [];
    await bus.subscribe("test", "result.published", async (event) => {
      received.push(event.type);
    });
    await bus.publish(
      makeEvent({
        id: "evt_1",
        type: "result.published",
        occurredAt: "2026-12-10T10:00:00.000Z",
        producer: "scoring",
        correlationId: "corr_1",
        payload: {
          revision: 1,
          publishedAt: "2026-12-10T10:00:00.000Z",
          announcedAt: "2026-12-10T10:00:00.000Z",
          candidateCount: 10,
          reason: "initial"
        }
      })
    );
    expect(received).toEqual(["result.published"]);
  });

  it("retries failed jobs and dead-letters after the limit", async () => {
    const bus = new InMemoryBus();
    let attempts = 0;
    await bus.consume(
      "jobs",
      async () => {
        attempts += 1;
        throw new Error("vendor down");
      },
      { maxAttempts: 3 }
    );
    await bus.enqueue("jobs", makeJob("notify", { id: 1 }, "corr"));
    await bus.drain("jobs", { maxAttempts: 3 });
    // maxAttempts counts total deliveries: three handler calls, then the DLQ.
    expect(attempts).toBe(3);
    expect(bus.deadLetters("jobs")).toHaveLength(1);
  });

  it("processes a job once and keeps the correlation id", async () => {
    const bus = new InMemoryBus();
    let seen = "";
    await bus.consume("jobs", async (job) => {
      seen = job.correlationId;
    });
    await bus.enqueue("jobs", makeJob("work", {}, "corr-42"));
    await bus.drain("jobs");
    expect(seen).toBe("corr-42");
  });
});

describe("outbox", () => {
  it("publishes claimed rows and marks them", async () => {
    const bus = new InMemoryBus();
    const rows: OutboxRecord[] = [
      {
        id: "evt_1",
        type: "application.submitted",
        version: 1,
        payload: { applicationId: "app_1" },
        correlationId: "corr_1",
        occurredAt: "2026-12-05T10:00:00.000Z",
        attempts: 0
      }
    ];
    const published: string[] = [];
    const repository: OutboxRepository = {
      async claim() {
        return rows;
      },
      async markPublished(id) {
        published.push(id);
      },
      async markFailed() {
        throw new Error("should not fail");
      }
    };
    const result = await dispatchOutbox(repository, bus, {
      now: "2026-12-05T10:00:01.000Z"
    });
    expect(result.published).toBe(1);
    expect(published).toEqual(["evt_1"]);
  });

  it("deduplicates events through the inbox", async () => {
    const processed: string[] = [];
    const seen = new Set<string>();
    const inbox: InboxRepository = {
      async seen(consumer, eventId) {
        return seen.has(`${consumer}:${eventId}`);
      },
      async mark(consumer, eventId) {
        seen.add(`${consumer}:${eventId}`);
      }
    };
    const event = makeEvent({
      id: "evt_1",
      type: "application.submitted",
      occurredAt: "2026-12-05T10:00:00.000Z",
      producer: "applications",
      correlationId: "corr",
      payload: {
        applicationId: "app_1",
        applicantId: "u1",
        submittedAt: "2026-12-05T10:00:00.000Z",
        districtPreferences: ["d1"],
        accessibility: "none"
      }
    });
    expect(
      await withInbox(inbox, "exam", event, async () => {
        processed.push(event.id);
      })
    ).toBe("processed");
    expect(
      await withInbox(inbox, "exam", event, async () => {
        processed.push(event.id);
      })
    ).toBe("duplicate");
    expect(processed).toEqual(["evt_1"]);
  });
});

describe("correlation context", () => {
  it("propagates one id across nested work", async () => {
    await withCorrelation("corr-1", async () => {
      expect(currentCorrelationId()).toBe("corr-1");
      await Promise.resolve();
      expect(currentCorrelationId()).toBe("corr-1");
    });
    expect(currentCorrelationId()).toBeUndefined();
  });
});
