import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { EventEnvelope } from "@parikshahub/shared";

export interface JobMessage<TPayload = unknown> {
  id: string;
  kind: string;
  payload: TPayload;
  correlationId: string;
  enqueuedAt: string;
  attempt?: number;
}

export interface BusHealth {
  ok: boolean;
  mode: "memory" | "rabbitmq";
  detail: string;
}

export interface ConsumeOptions {
  prefetch?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
}

export interface EventBus {
  publish(event: EventEnvelope): Promise<void>;
  enqueue<TPayload>(queue: string, job: JobMessage<TPayload>, options?: { priority?: number }): Promise<void>;
  consume<TPayload>(
    queue: string,
    handler: (job: JobMessage<TPayload>) => Promise<void>,
    options?: ConsumeOptions
  ): Promise<void>;
  subscribe(
    consumer: string,
    eventType: string,
    handler: (event: EventEnvelope) => Promise<void>,
    options?: ConsumeOptions
  ): Promise<void>;
  health(): Promise<BusHealth>;
  close(): Promise<void>;
}

export function makeJob<TPayload>(
  kind: string,
  payload: TPayload,
  correlationId = currentCorrelationId() ?? randomUUID()
): JobMessage<TPayload> {
  return {
    id: randomUUID(),
    kind,
    payload,
    correlationId,
    enqueuedAt: new Date().toISOString()
  };
}

/* -------------------------------------------------------------------------- */
/* Correlation                                                                */
/* -------------------------------------------------------------------------- */

const correlationStorage = new AsyncLocalStorage<string>();

export function currentCorrelationId(): string | undefined {
  return correlationStorage.getStore();
}

export function withCorrelation<T>(correlationId: string, work: () => T): T {
  return correlationStorage.run(correlationId, work);
}

export function newCorrelationId(): string {
  return `corr_${randomUUID()}`;
}

/* -------------------------------------------------------------------------- */
/* In-memory bus (tests, scenario runner, single-process development)         */
/* -------------------------------------------------------------------------- */

interface QueueState {
  jobs: JobMessage[];
  handler?: (job: JobMessage) => Promise<void>;
  deadLetters: JobMessage[];
  attempts: Map<string, number>;
}

export class InMemoryBus implements EventBus {
  private readonly queues = new Map<string, QueueState>();
  private readonly subscribers = new Map<
    string,
    Array<{ eventType: string; handler: (event: EventEnvelope) => Promise<void> }>
  >();
  private readonly events: EventEnvelope[] = [];
  private closed = false;

  async publish(event: EventEnvelope): Promise<void> {
    this.events.push(event);
    const all = [...this.subscribers.values()].flat();
    for (const subscriber of all) {
      if (
        subscriber.eventType === "*" ||
        subscriber.eventType === event.type ||
        subscriber.eventType === `${event.type}.v${event.version}`
      ) {
        await subscriber.handler(event);
      }
    }
  }

  async enqueue<TPayload>(
    queue: string,
    job: JobMessage<TPayload>,
    _options?: { priority?: number }
  ): Promise<void> {
    const state = this.queueState(queue);
    state.jobs.push(job as JobMessage);
  }

  async consume<TPayload>(
    queue: string,
    handler: (job: JobMessage<TPayload>) => Promise<void>,
    options: ConsumeOptions = {}
  ): Promise<void> {
    const state = this.queueState(queue);
    state.handler = handler as (job: JobMessage) => Promise<void>;
    await this.drain(queue, options);
  }

  async subscribe(
    _consumer: string,
    eventType: string,
    handler: (event: EventEnvelope) => Promise<void>,
    _options?: ConsumeOptions
  ): Promise<void> {
    const list = this.subscribers.get("all") ?? [];
    list.push({ eventType, handler });
    this.subscribers.set("all", list);
  }

  async health(): Promise<BusHealth> {
    return { ok: !this.closed, mode: "memory", detail: "in-process bus" };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Processes every queued job, including retries, until the queues drain. */
  async drain(queue?: string, options: ConsumeOptions = {}): Promise<void> {
    const queues = queue ? [queue] : [...this.queues.keys()];
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const name of queues) {
        const state = this.queues.get(name);
        if (!state?.handler) {
          continue;
        }
        while (state.jobs.length > 0) {
          const job = state.jobs.shift()!;
          progressed = true;
          try {
            await state.handler(job);
            state.attempts.delete(job.id);
          } catch (error) {
            const attempt = (state.attempts.get(job.id) ?? job.attempt ?? 1) + 1;
            state.attempts.set(job.id, attempt);
            const maxAttempts = options.maxAttempts ?? 5;
            if (attempt > maxAttempts) {
              state.deadLetters.push({ ...job, attempt });
            } else {
              state.jobs.push({ ...job, attempt });
            }
            void error;
          }
        }
      }
    }
  }

  eventsPublished(): readonly EventEnvelope[] {
    return this.events;
  }

  deadLetters(queue: string): readonly JobMessage[] {
    return this.queueState(queue).deadLetters;
  }

  private queueState(queue: string): QueueState {
    let state = this.queues.get(queue);
    if (!state) {
      state = { jobs: [], deadLetters: [], attempts: new Map() };
      this.queues.set(queue, state);
    }
    return state;
  }
}

/* -------------------------------------------------------------------------- */
/* Outbox / inbox                                                             */
/* -------------------------------------------------------------------------- */

export interface OutboxRecord {
  id: string;
  type: string;
  version: number;
  payload: unknown;
  correlationId: string;
  causationId?: string | null;
  occurredAt: string;
  attempts: number;
}

export interface OutboxRepository {
  claim(limit: number, now: string): Promise<OutboxRecord[]>;
  markPublished(id: string, publishedAt: string): Promise<void>;
  markFailed(id: string, nextAttemptAt: string, error: string): Promise<void>;
}

export interface InboxRepository {
  seen(consumer: string, eventId: string): Promise<boolean>;
  mark(consumer: string, eventId: string): Promise<void>;
}

/**
 * Claims pending outbox rows and publishes them. The state change that produced
 * the event and the outbox row are written in the same database transaction, so
 * a crash between the two cannot leave a service announcing something it did
 * not persist.
 */
export async function dispatchOutbox(
  repository: OutboxRepository,
  bus: EventBus,
  options: { now: string; limit?: number }
): Promise<{ published: number; failed: number }> {
  const records = await repository.claim(options.limit ?? 50, options.now);
  let published = 0;
  let failed = 0;
  for (const record of records) {
    try {
      await bus.publish({
        id: record.id,
        type: record.type as EventEnvelope["type"],
        version: record.version,
        occurredAt: record.occurredAt,
        producer: "outbox",
        correlationId: record.correlationId,
        ...(record.causationId ? { causationId: record.causationId } : {}),
        payload: record.payload
      });
      await repository.markPublished(record.id, options.now);
      published += 1;
    } catch (error) {
      const delayMs = Math.min(5 * 60_000, 2 ** record.attempts * 1_000);
      await repository.markFailed(
        record.id,
        new Date(new Date(options.now).getTime() + delayMs).toISOString(),
        error instanceof Error ? error.message : String(error)
      );
      failed += 1;
    }
  }
  return { published, failed };
}

/**
 * Wraps an idempotent consumer. If the event id has already been processed by
 * this consumer, the handler is skipped.
 */
export async function withInbox(
  inbox: InboxRepository,
  consumer: string,
  event: EventEnvelope,
  handler: () => Promise<void>
): Promise<"processed" | "duplicate"> {
  if (await inbox.seen(consumer, event.id)) {
    return "duplicate";
  }
  await handler();
  await inbox.mark(consumer, event.id);
  return "processed";
}
