/**
 * Event versioning and tolerant consumption.
 *
 * Events are additive. A consumer must ignore fields it does not know, accept
 * an older version through an upcaster, and never assume that a field added in
 * a later version is present. Scenario 17 runs old and new consumers side by
 * side.
 */

import type { EventEnvelope, EventPayloads, EventType } from "@parikshahub/shared";

export interface VersionedEvent {
  type: EventType;
  version: number;
  payload: Record<string, unknown>;
}

/**
 * Upcasts a known event to the current shape. Unknown event types are passed
 * through untouched so a new producer cannot break an old consumer.
 */
export function upcastEvent(event: VersionedEvent): VersionedEvent {
  if (event.type === "result.published" && event.version === 1) {
    return {
      type: event.type,
      version: 2,
      payload: {
        reason: "initial publication",
        ...event.payload
      }
    };
  }
  if (event.type === "application.submitted" && event.version === 1) {
    return {
      type: event.type,
      version: 2,
      payload: {
        accessibility: "none",
        ...event.payload
      }
    };
  }
  if (event.type === "admitcard.generated" && event.version === 1) {
    return {
      type: event.type,
      version: 2,
      payload: {
        reason: "bulk",
        ...event.payload
      }
    };
  }
  return event;
}

/**
 * A consumer that only reads known fields. Extra fields in a newer event are
 * ignored rather than rejected.
 */
export function readResultPublished(event: VersionedEvent): {
  revision: number;
  publishedAt: string;
  announcedAt: string;
  candidateCount: number;
  reason: string;
} {
  const upgraded = upcastEvent(event);
  const payload = upgraded.payload as Partial<EventPayloads["result.published"]>;
  if (
    typeof payload.revision !== "number" ||
    typeof payload.publishedAt !== "string" ||
    typeof payload.announcedAt !== "string"
  ) {
    throw new Error("result.published is missing required fields");
  }
  return {
    revision: payload.revision,
    publishedAt: payload.publishedAt,
    announcedAt: payload.announcedAt,
    candidateCount: payload.candidateCount ?? 0,
    reason: payload.reason ?? "initial publication"
  };
}

export interface ConsumerRegistry {
  handle(event: VersionedEvent): void;
}

/**
 * Delivers one event to every registered consumer, isolating failures. This is
 * the shape used by the in-memory bus tests and the service dispatcher.
 */
export function dispatchTolerantly(
  event: VersionedEvent,
  consumers: readonly ConsumerRegistry[]
): { delivered: number; failures: Array<{ index: number; error: string }> } {
  let delivered = 0;
  const failures: Array<{ index: number; error: string }> = [];
  consumers.forEach((consumer, index) => {
    try {
      consumer.handle(upcastEvent(event));
      delivered += 1;
    } catch (error) {
      failures.push({
        index,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });
  return { delivered, failures };
}

export function eventEnvelopeToVersioned(
  envelope: EventEnvelope<unknown>
): VersionedEvent {
  return {
    type: envelope.type,
    version: envelope.version,
    payload: envelope.payload as Record<string, unknown>
  };
}
