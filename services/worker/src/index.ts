import { randomUUID } from "node:crypto";
import express from "express";
import {
  createPlatformContext,
  deliverDepartmentNotification,
  deliverNotification,
  env,
  generateAdmitCard,
  internalJson,
  rescoreShift,
  runAllocation,
  scoreOneSheet,
  startService,
  sweepPendingNotifications
} from "@parikshahub/platform";
import { QUEUES } from "@parikshahub/shared";

interface QueueStats {
  processed: number;
  failed: number;
  lastError?: string;
  lastProcessedAt?: string;
}

const context = await createPlatformContext();
const stats = new Map<string, QueueStats>();
const kinds = new Set(
  env.WORKER_KINDS.split(",")
    .map((kind) => kind.trim())
    .filter(Boolean)
);

function record(queue: string, error?: unknown): void {
  const current = stats.get(queue) ?? { processed: 0, failed: 0 };
  if (error) {
    current.failed += 1;
    current.lastError = error instanceof Error ? error.message : String(error);
  } else {
    current.processed += 1;
    current.lastProcessedAt = new Date().toISOString();
  }
  stats.set(queue, current);
}

async function consumeAdmitCards(): Promise<void> {
  await context.bus.consume<{
    applicationId: string;
    version: number;
    reason: string;
  }>(
    QUEUES.admitCard,
    async (job) => {
      try {
        const now = await context.clock.now();
        await generateAdmitCard(
          {
            prisma: context.prisma,
            store: context.store,
            bus: context.bus,
            now,
            secret: env.ADMIT_CARD_SECRET
          },
          {
            applicationId: job.payload.applicationId,
            version: job.payload.version
          }
        );
        record(QUEUES.admitCard);
      } catch (error) {
        record(QUEUES.admitCard, error);
        throw error;
      }
    },
    { prefetch: 8, maxAttempts: 8, retryBaseMs: 1_000 }
  );
}

async function consumeAllocation(): Promise<void> {
  await context.bus.consume<{ shiftId: string; reason?: string }>(
    QUEUES.allocation,
    async (job) => {
      try {
        await runAllocation(context.prisma, {
          shiftId: job.payload.shiftId,
          reason:
            job.payload.reason === "centre_cancelled"
              ? "centre_cancelled"
              : job.payload.reason === "rerun"
                ? "rerun"
                : "initial"
        });
        record(QUEUES.allocation);
      } catch (error) {
        record(QUEUES.allocation, error);
        throw error;
      }
    },
    { prefetch: 1, maxAttempts: 5, retryBaseMs: 2_000 }
  );
}

async function consumeScoring(): Promise<void> {
  await context.bus.consume<{
    sheetId?: string;
    shiftId?: string;
    keyVersionId?: string;
    reason?: string;
  }>(
    QUEUES.scoring,
    async (job) => {
      try {
        const now = await context.clock.now();
        if (job.kind === "rescore" || job.payload.keyVersionId) {
          if (!job.payload.shiftId || !job.payload.keyVersionId) {
            throw new Error("rescore job requires shiftId and keyVersionId");
          }
          await rescoreShift(context.prisma, {
            shiftId: job.payload.shiftId,
            keyVersionId: job.payload.keyVersionId,
            reason: job.payload.reason ?? "Rescore",
            now,
            finalize: true
          });
        } else if (job.payload.sheetId) {
          await scoreOneSheet(context.prisma, {
            sheetId: job.payload.sheetId,
            now
          });
        } else {
          throw new Error("scoring job requires sheetId or keyVersionId");
        }
        record(QUEUES.scoring);
      } catch (error) {
        record(QUEUES.scoring, error);
        throw error;
      }
    },
    { prefetch: 8, maxAttempts: 8, retryBaseMs: 1_000 }
  );
}

async function consumeNotifications(): Promise<void> {
  await context.bus.consume<{ notificationId: string }>(
    QUEUES.notification,
    async (job) => {
      try {
        const now = await context.clock.now();
        await deliverNotification(context.prisma, context.bus, {
          notificationId: job.payload.notificationId,
          now
        });
        record(QUEUES.notification);
      } catch (error) {
        record(QUEUES.notification, error);
        throw error;
      }
    },
    { prefetch: 16, maxAttempts: 8, retryBaseMs: 1_000 }
  );
}

async function consumeDepartments(): Promise<void> {
  await context.bus.consume<{ notificationId: string }>(
    QUEUES.department,
    async (job) => {
      try {
        const now = await context.clock.now();
        await deliverDepartmentNotification(context.prisma, {
          notificationId: job.payload.notificationId,
          now
        });
        record(QUEUES.department);
      } catch (error) {
        record(QUEUES.department, error);
        throw error;
      }
    },
    { prefetch: 4, maxAttempts: 8, retryBaseMs: 5_000 }
  );
}

async function consumeScanning(): Promise<void> {
  await context.bus.consume<{
    hubId: string;
    batchId: string;
    total: number;
    sheets: unknown[];
  }>(
    QUEUES.scan,
    async (job) => {
      try {
        await internalJson(env.SCORING_URL, "/internal/uploads/batch", {
          body: job.payload,
          correlationId: job.correlationId
        });
        record(QUEUES.scan);
      } catch (error) {
        record(QUEUES.scan, error);
        throw error;
      }
    },
    { prefetch: 4, maxAttempts: 6, retryBaseMs: 2_000 }
  );
}

/**
 * Department endpoints can be down for hours. RabbitMQ retry queues cover the
 * first few minutes; this sweeper is the durable long tail. It leases the row
 * in PostgreSQL before enqueuing, so duplicate sweeps across worker replicas
 * cannot produce duplicate deliveries, and a crash between the update and the
 * enqueue only delays the notification.
 */
async function sweepDepartmentNotifications(): Promise<void> {
  const now = await context.clock.now();
  const nowDate = new Date(now);
  const due = await context.prisma.departmentNotification.findMany({
    where: { status: "pending", nextAttemptAt: { lte: nowDate } },
    orderBy: { nextAttemptAt: "asc" },
    take: 50
  });
  for (const notification of due) {
    const leased = await context.prisma.departmentNotification.updateMany({
      where: {
        id: notification.id,
        status: "pending",
        nextAttemptAt: { lte: nowDate }
      },
      data: { nextAttemptAt: new Date(nowDate.getTime() + 15_000) }
    });
    if (leased.count === 0) {
      continue;
    }
    await context.bus.enqueue(
      QUEUES.department,
      {
        id: randomUUID(),
        kind: "department",
        payload: { notificationId: notification.id },
        correlationId: `department_sweep_${notification.id}`,
        enqueuedAt: now
      },
      { priority: 6 }
    );
  }
}

function startDepartmentSweeper(): void {
  const timer = setInterval(() => {
    void sweepDepartmentNotifications().catch((error) => {
      console.error(
        "[worker] department sweep failed",
        error instanceof Error ? error.message : error
      );
    });
  }, 5_000);
  timer.unref();
  void sweepDepartmentNotifications().catch((error) => {
    console.error(
      "[worker] department sweep failed",
      error instanceof Error ? error.message : error
    );
  });
}

async function sweepNotifications(): Promise<void> {
  const now = await context.clock.now();
  await sweepPendingNotifications(context.prisma, context.bus, { now });
}

function startNotificationSweeper(): void {
  const timer = setInterval(() => {
    void sweepNotifications().catch((error) => {
      console.error(
        "[worker] notification sweep failed",
        error instanceof Error ? error.message : error
      );
    });
  }, 5_000);
  timer.unref();
  void sweepNotifications().catch((error) => {
    console.error(
      "[worker] notification sweep failed",
      error instanceof Error ? error.message : error
    );
  });
}

const consumers: Array<{ kind: string; start: () => Promise<void> }> = [
  { kind: "admitcard", start: consumeAdmitCards },
  { kind: "allocation", start: consumeAllocation },
  { kind: "scoring", start: consumeScoring },
  { kind: "notification", start: consumeNotifications },
  { kind: "department", start: consumeDepartments },
  { kind: "scan", start: consumeScanning }
];

for (const consumer of consumers) {
  if (kinds.has(consumer.kind)) {
    await consumer.start();
    console.log(`[worker] consuming ${consumer.kind}`);
  }
}

if (kinds.has("department")) {
  startDepartmentSweeper();
  console.log("[worker] department notification sweeper started");
}

if (kinds.has("notification")) {
  startNotificationSweeper();
  console.log("[worker] notification recovery sweeper started");
}

const app = express();
app.get("/health", (_request, response) => {
  response.json({
    status: "ok",
    service: "worker",
    kinds: [...kinds],
    timestamp: new Date().toISOString()
  });
});
app.get("/ready", async (_request, response) => {
  try {
    await context.prisma.$queryRaw`SELECT 1`;
    const health = await context.bus.health();
    response.status(health.ok ? 200 : 503).json({
      status: health.ok ? "ready" : "not_ready",
      bus: health
    });
  } catch (error) {
    response.status(503).json({
      status: "not_ready",
      message: error instanceof Error ? error.message : String(error)
    });
  }
});
app.get("/stats", (_request, response) => {
  response.json({
    kinds: [...kinds],
    queues: Object.fromEntries(stats)
  });
});

startService({
  name: "worker",
  app,
  port: Number(process.env.WORKER_PORT ?? 4300),
  close: () => context.close()
});
