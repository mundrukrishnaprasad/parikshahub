import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@parikshahub/db";
import type { EventBus, InboxRepository, OutboxRepository } from "@parikshahub/bus";
import { dispatchOutbox } from "@parikshahub/bus";
import type { EventEnvelope, EventPayloads, EventType } from "@parikshahub/shared";
import { isUniqueViolation } from "./prismaErrors.js";

export interface OutboxWriter {
  outboxEvent: {
    create(args: {
      data: {
        id: string;
        type: string;
        version: number;
        payload: object;
        correlationId: string;
        causationId: string | null;
        occurredAt: Date;
        nextAttemptAt: Date;
      };
    }): Promise<unknown>;
  };
}

export interface AppendEventInput<T extends EventType> {
  id?: string;
  type: T;
  version?: number;
  payload: EventPayloads[T];
  correlationId: string;
  causationId?: string;
  producer: string;
  occurredAt: string;
}

/**
 * Writes an event into the same transaction as the state change that produced
 * it. The dispatcher publishes it afterwards, so a crash between the two can
 * only delay the event, never make the platform announce something it did not
 * persist.
 */
export async function appendEvent<T extends EventType>(
  writer: OutboxWriter,
  input: AppendEventInput<T>
): Promise<string> {
  const id = input.id ?? `evt_${randomUUID()}`;
  await writer.outboxEvent.create({
    data: {
      id,
      type: input.type,
      version: input.version ?? 1,
      payload: input.payload as object,
      correlationId: input.correlationId,
      causationId: input.causationId ?? null,
      occurredAt: new Date(input.occurredAt),
      nextAttemptAt: new Date(input.occurredAt)
    }
  });
  return id;
}

export function prismaOutboxRepository(prisma: PrismaClient): OutboxRepository {
  return {
    async claim(limit, now) {
      // Seven processes run a dispatcher. Claiming with a read followed by an
      // update lets two of them publish the same row. Claim atomically instead:
      // lock candidate rows with SKIP LOCKED, mark them publishing, and lease
      // them so a crashed dispatcher's rows become eligible again.
      const nowDate = new Date(now);
      const leaseUntil = new Date(nowDate.getTime() + 60_000);
      const claimed = await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE outbox_events
        SET status = 'publishing', "nextAttemptAt" = ${leaseUntil}
        WHERE id IN (
          SELECT id FROM outbox_events
          WHERE status IN ('pending', 'publishing')
            AND "nextAttemptAt" <= ${nowDate}
          ORDER BY "occurredAt" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id
      `;
      if (claimed.length === 0) {
        return [];
      }
      const rows = await prisma.outboxEvent.findMany({
        where: { id: { in: claimed.map((row) => row.id) } },
        orderBy: { occurredAt: "asc" }
      });
      return rows.map((row) => ({
        id: row.id,
        type: row.type,
        version: row.version,
        payload: row.payload,
        correlationId: row.correlationId,
        causationId: row.causationId,
        occurredAt: row.occurredAt.toISOString(),
        attempts: row.attempts
      }));
    },
    async markPublished(id, publishedAt) {
      await prisma.outboxEvent.update({
        where: { id },
        data: {
          status: "published",
          publishedAt: new Date(publishedAt),
          attempts: { increment: 1 }
        }
      });
    },
    async markFailed(id, nextAttemptAt, error) {
      await prisma.outboxEvent.update({
        where: { id },
        data: {
          status: "pending",
          nextAttemptAt: new Date(nextAttemptAt),
          attempts: { increment: 1 }
        }
      });
    }
  };
}

export function prismaInboxRepository(prisma: PrismaClient): InboxRepository {
  return {
    async seen(consumer, eventId) {
      const row = await prisma.inboxEvent.findUnique({
        where: { consumer_eventId: { consumer, eventId } }
      });
      return Boolean(row);
    },
    async mark(consumer, eventId) {
      try {
        await prisma.inboxEvent.upsert({
          where: { consumer_eventId: { consumer, eventId } },
          update: {},
          create: {
            id: `inbox_${consumer}_${eventId}`,
            consumer,
            eventId,
            processedAt: new Date()
          }
        });
      } catch (error) {
        // At-least-once delivery lets two consumers mark the same event at the
        // same instant. Losing that race still means the event is recorded, so
        // treat the unique violation as success.
        if (!isUniqueViolation(error)) {
          throw error;
        }
      }
    }
  };
}

export interface OutboxDispatcher {
  dispatchOnce(): Promise<{ published: number; failed: number }>;
  stop(): void;
}

export function startOutboxDispatcher(input: {
  prisma: PrismaClient;
  bus: EventBus;
  intervalMs: number;
  now?: () => Promise<string>;
  onError?: (error: unknown) => void;
}): OutboxDispatcher {
  const repository = prismaOutboxRepository(input.prisma);
  let stopped = false;
  let running = false;

  async function dispatchOnce(): Promise<{ published: number; failed: number }> {
    // Outbox timestamps come from the shared simulated clock, so eligibility
    // must be evaluated against the same clock. Using wall time here would
    // hide every event whose simulated time is ahead of the host clock.
    const now = input.now ? await input.now() : new Date().toISOString();
    return dispatchOutbox(repository, input.bus, { now, limit: 100 });
  }

  async function tick(): Promise<void> {
    if (stopped || running) {
      return;
    }
    running = true;
    try {
      await dispatchOnce();
    } catch (error) {
      input.onError?.(error);
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => {
    void tick();
  }, input.intervalMs);
  timer.unref();
  void tick();

  return {
    dispatchOnce,
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}

export function eventToEnvelope(
  record: {
    id: string;
    type: string;
    version: number;
    payload: unknown;
    correlationId: string;
    causationId?: string | null;
    occurredAt: string;
  },
  producer = "outbox"
): EventEnvelope {
  return {
    id: record.id,
    type: record.type as EventType,
    version: record.version,
    occurredAt: record.occurredAt,
    producer,
    correlationId: record.correlationId,
    ...(record.causationId ? { causationId: record.causationId } : {}),
    payload: record.payload
  };
}
