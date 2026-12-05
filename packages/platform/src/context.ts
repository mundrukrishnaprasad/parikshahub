import { createBus, type EventBus } from "@parikshahub/bus";
import { createPrismaClient, type PrismaClient } from "@parikshahub/db";
import { SystemClock } from "./clock.js";
import { env } from "./config.js";
import { startOutboxDispatcher, type OutboxDispatcher } from "./outbox.js";
import { ObjectStore } from "./s3.js";

export interface PlatformContext {
  prisma: PrismaClient;
  bus: EventBus;
  clock: SystemClock;
  store: ObjectStore;
  outbox: OutboxDispatcher;
  close(): Promise<void>;
}

/**
 * Every long-running process builds the same context. The only difference
 * between a service and a worker is which queues and events it consumes.
 */
export async function createPlatformContext(options: {
  busMode?: "memory" | "rabbitmq";
  startOutbox?: boolean;
  ensureBucket?: boolean;
} = {}): Promise<PlatformContext> {
  const prisma = createPrismaClient(env.DATABASE_URL);
  const bus = await createBus({
    mode: options.busMode ?? env.BUS_MODE,
    url: env.RABBITMQ_URL
  });
  const clock = new SystemClock(prisma);
  const store = new ObjectStore({
    endpoint: env.S3_ENDPOINT,
    bucket: env.S3_BUCKET,
    accessKey: env.S3_ACCESS_KEY,
    secretKey: env.S3_SECRET_KEY,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE
  });
  if (options.ensureBucket !== false) {
    await store.ensureBucket();
  }
  const outbox = startOutboxDispatcher({
    prisma,
    bus,
    intervalMs: env.OUTBOX_INTERVAL_MS,
    now: () => clock.now(),
    onError: (error) => {
      console.error(
        "[outbox] dispatch failed",
        error instanceof Error ? error.message : error
      );
    }
  });

  return {
    prisma,
    bus,
    clock,
    store,
    outbox,
    async close() {
      outbox.stop();
      await bus.close();
      await prisma.$disconnect();
    }
  };
}
