import { InMemoryBus, type EventBus } from "./index.js";
import { RabbitBus } from "./rabbit.js";

export interface CreateBusOptions {
  mode?: "memory" | "rabbitmq";
  url?: string;
  attempts?: number;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Creates the broker adapter. Development and tests default to the in-memory
 * bus; Docker sets BUS_MODE=rabbitmq and RABBITMQ_URL.
 *
 * A service must never silently fall back to an in-memory bus in a multi-process
 * deployment: the process would look healthy while its events disappeared into
 * its own heap. We retry the broker for a bounded period and then fail to boot,
 * which lets the container restart policy or orchestrator handle it.
 */
export async function createBus(options: CreateBusOptions = {}): Promise<EventBus> {
  const mode =
    options.mode ??
    (process.env.BUS_MODE as "memory" | "rabbitmq" | undefined) ??
    "memory";
  if (mode === "memory") {
    return new InMemoryBus();
  }
  const url = options.url ?? process.env.RABBITMQ_URL;
  if (!url) {
    throw new Error("BUS_MODE=rabbitmq requires RABBITMQ_URL");
  }
  const attempts = Math.max(1, options.attempts ?? 12);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const bus = new RabbitBus(url);
    try {
      await bus.connect();
      console.log(`[bus] connected to RabbitMQ on attempt ${attempt}`);
      return bus;
    } catch (error) {
      lastError = error;
      await bus.close().catch(() => undefined);
      console.warn(
        `[bus] RabbitMQ connection attempt ${attempt}/${attempts} failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      if (attempt < attempts) {
        await delay(Math.min(5_000, 500 * attempt));
      }
    }
  }
  throw new Error(
    `Could not connect to RabbitMQ after ${attempts} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}
