import amqp, {
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage
} from "amqplib";
import type { EventEnvelope } from "@parikshahub/shared";
import {
  currentCorrelationId,
  type BusHealth,
  type ConsumeOptions,
  type EventBus,
  type JobMessage
} from "./index.js";

const EXCHANGE = "pariksha.events";

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, "_");
}

/**
 * RabbitMQ adapter.
 *
 * - Events are published to a durable topic exchange, one routing key per event
 *   type. Each consumer gets its own durable queue, so a new consumer can be
 *   added without affecting the others.
 * - Jobs go to durable work queues with a priority field, which is how an
 *   urgent reissued admit card overtakes a bulk run.
 * - Failed deliveries go to a per-attempt TTL retry queue and dead-letter back
 *   to the work queue. After the attempt limit the message goes to the DLQ.
 */
export class RabbitBus implements EventBus {
  private connection?: ChannelModel;
  private channel?: ConfirmChannel;
  private readonly url: string;
  private readonly retryBaseMs: number;

  constructor(url: string, retryBaseMs = 1_000) {
    this.url = url;
    this.retryBaseMs = retryBaseMs;
  }

  async connect(): Promise<void> {
    this.connection = await amqp.connect(this.url);
    this.channel = await this.connection.createConfirmChannel();
    await this.channel.assertExchange(EXCHANGE, "topic", { durable: true });
    this.connection.on("close", () => {
      this.channel = undefined;
    });
  }

  private requireChannel(): ConfirmChannel {
    if (!this.channel) {
      throw new Error("RabbitMQ channel is not connected");
    }
    return this.channel;
  }

  async publish(event: EventEnvelope): Promise<void> {
    const channel = this.requireChannel();
    channel.publish(
      EXCHANGE,
      event.type,
      Buffer.from(JSON.stringify(event)),
      {
        persistent: true,
        messageId: event.id,
        contentType: "application/json",
        correlationId: event.correlationId,
        timestamp: Date.now(),
        headers: {
          "x-event-version": event.version,
          "x-producer": event.producer
        }
      }
    );
    await channel.waitForConfirms();
  }

  async enqueue<TPayload>(
    queue: string,
    job: JobMessage<TPayload>,
    options: { priority?: number } = {}
  ): Promise<void> {
    const channel = this.requireChannel();
    await channel.assertQueue(queue, { durable: true, maxPriority: 10 });
    channel.publish("", queue, Buffer.from(JSON.stringify(job)), {
      persistent: true,
      messageId: job.id,
      contentType: "application/json",
      priority: options.priority ?? 5,
      correlationId: job.correlationId,
      timestamp: Date.now()
    });
    await channel.waitForConfirms();
  }

  async consume<TPayload>(
    queue: string,
    handler: (job: JobMessage<TPayload>) => Promise<void>,
    options: ConsumeOptions = {}
  ): Promise<void> {
    const channel = this.requireChannel();
    const maxAttempts = options.maxAttempts ?? 8;
    await channel.assertQueue(queue, { durable: true, maxPriority: 10 });
    await channel.assertQueue(`${queue}.dlq`, { durable: true });
    await this.declareRetryQueues(queue, maxAttempts);

    await channel.prefetch(options.prefetch ?? 20);
    await channel.consume(
      queue,
      (message) => {
        if (!message) {
          return;
        }
        void this.handleJob(channel, queue, message, handler, maxAttempts);
      },
      { noAck: false }
    );
  }

  async subscribe(
    consumer: string,
    eventType: string,
    handler: (event: EventEnvelope) => Promise<void>,
    options: ConsumeOptions = {}
  ): Promise<void> {
    const channel = this.requireChannel();
    const queue = `pariksha.events.${safeName(consumer)}.${safeName(eventType)}`;
    const maxAttempts = options.maxAttempts ?? 8;
    await channel.assertQueue(queue, { durable: true });
    await channel.bindQueue(queue, EXCHANGE, eventType);
    await channel.assertQueue(`${queue}.dlq`, { durable: true });
    await this.declareRetryQueues(queue, maxAttempts);
    await channel.prefetch(options.prefetch ?? 20);
    await channel.consume(
      queue,
      (message) => {
        if (!message) {
          return;
        }
        void this.handleEvent(channel, queue, message, handler, maxAttempts);
      },
      { noAck: false }
    );
  }

  private async handleJob<TPayload>(
    channel: ConfirmChannel,
    queue: string,
    message: ConsumeMessage,
    handler: (job: JobMessage<TPayload>) => Promise<void>,
    maxAttempts: number
  ): Promise<void> {
    try {
      const job = JSON.parse(message.content.toString()) as JobMessage<TPayload>;
      await handler(job);
      channel.ack(message);
    } catch (error) {
      await this.retryOrDeadLetter(channel, queue, message, maxAttempts, error);
    }
  }

  private async handleEvent(
    channel: ConfirmChannel,
    queue: string,
    message: ConsumeMessage,
    handler: (event: EventEnvelope) => Promise<void>,
    maxAttempts: number
  ): Promise<void> {
    try {
      const event = JSON.parse(message.content.toString()) as EventEnvelope;
      await handler(event);
      channel.ack(message);
    } catch (error) {
      await this.retryOrDeadLetter(channel, queue, message, maxAttempts, error);
    }
  }

  private async retryOrDeadLetter(
    channel: ConfirmChannel,
    queue: string,
    message: ConsumeMessage,
    maxAttempts: number,
    error: unknown
  ): Promise<void> {
    const attempt = Number(message.properties.headers?.["x-attempt"] ?? 1);
    const detail = error instanceof Error ? error.message : String(error);
    if (attempt >= maxAttempts) {
      channel.publish("", `${queue}.dlq`, message.content, {
        persistent: true,
        contentType: "application/json",
        headers: {
          ...(message.properties.headers ?? {}),
          "x-attempt": attempt,
          "x-error": detail.slice(0, 500),
          "x-failed-at": new Date().toISOString()
        },
        correlationId: message.properties.correlationId,
        messageId: message.properties.messageId
      });
      channel.ack(message);
      return;
    }

    const retryQueue = `${queue}.retry.${attempt + 1}`;
    channel.publish("", retryQueue, message.content, {
      persistent: true,
      contentType: "application/json",
      headers: {
        ...(message.properties.headers ?? {}),
        "x-attempt": attempt + 1,
        "x-error": detail.slice(0, 500)
      },
      correlationId:
        message.properties.correlationId ?? currentCorrelationId() ?? undefined,
      messageId: message.properties.messageId
    });
    channel.ack(message);
  }

  private async declareRetryQueues(queue: string, maxAttempts: number): Promise<void> {
    const channel = this.requireChannel();
    for (let attempt = 2; attempt <= maxAttempts; attempt += 1) {
      const delay = Math.min(
        5 * 60_000,
        this.retryBaseMs * 2 ** (attempt - 2)
      );
      await channel.assertQueue(`${queue}.retry.${attempt}`, {
        durable: true,
        arguments: {
          "x-message-ttl": delay,
          "x-dead-letter-exchange": "",
          "x-dead-letter-routing-key": queue
        }
      });
    }
  }

  async health(): Promise<BusHealth> {
    try {
      const channel = this.requireChannel();
      await channel.assertExchange(EXCHANGE, "topic", { durable: true });
      return { ok: true, mode: "rabbitmq", detail: "exchange reachable" };
    } catch (error) {
      return {
        ok: false,
        mode: "rabbitmq",
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async close(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
    this.channel = undefined;
    this.connection = undefined;
  }
}
