import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import { withInbox, type EventBus } from "@parikshahub/bus";
import type { PrismaClient } from "@parikshahub/db";
import type { Channel } from "@parikshahub/domain";
import {
  appendEvent,
  asyncHandler,
  authMiddleware,
  correlationMiddleware,
  createDepartmentCampaign,
  createNotificationCampaign,
  createSingleNotification,
  env,
  errorHandler,
  handleNotificationReceipt,
  HttpError,
  internalOnly,
  listResultRecipients,
  parsePagination,
  prismaInboxRepository,
  requireRoles,
  type PlatformContext
} from "@parikshahub/platform";
import { QUEUES } from "@parikshahub/shared";

const CampaignSchema = z.object({
  template: z.string().min(1),
  revision: z.number().int().positive(),
  applicationIds: z.array(z.string().min(1)).optional(),
  channels: z.array(z.enum(["sms", "whatsapp", "email"])).min(1).default(["sms"])
});

const InternalNotificationSchema = z.object({
  notificationId: z.string().min(1),
  applicationId: z.string().min(1),
  channel: z.enum(["sms", "whatsapp", "email"]),
  template: z.string().min(1),
  revision: z.number().int().positive(),
  correlationId: z.string().optional()
});

const DepartmentCampaignSchema = z.object({
  revision: z.number().int().positive(),
  reason: z.string().min(3).default("Result publication")
});

const ReceiptSchema = z.object({
  vendorMessageId: z.string().min(1),
  status: z.enum(["delivered", "failed"]),
  occurredAt: z.string().optional(),
  reason: z.string().optional()
});

export interface NotificationsContext {
  prisma: PrismaClient;
  bus: EventBus;
  clock: { now(): Promise<string> };
}

export async function enqueueDepartmentCampaign(
  context: NotificationsContext,
  input: { revision: number; reason: string; now: string }
): Promise<{ created: number; departments: number; queued: number }> {
  const campaign = await createDepartmentCampaign(context.prisma, {
    revision: input.revision,
    reason: input.reason,
    now: input.now
  });
  const pending = await context.prisma.departmentNotification.findMany({
    where: { revision: input.revision, status: "pending" },
    orderBy: { id: "asc" }
  });
  for (const notification of pending) {
    await context.bus.enqueue(
      QUEUES.department,
      {
        id: randomUUID(),
        kind: "department",
        payload: { notificationId: notification.id },
        correlationId: `department_revision_${input.revision}`,
        enqueuedAt: input.now
      },
      { priority: 6 }
    );
    await context.prisma.$transaction(async (tx) => {
      await appendEvent(tx, {
        type: "department.notification.requested",
        producer: "notifications",
        correlationId: `department_revision_${input.revision}`,
        occurredAt: input.now,
        payload: {
          notificationId: notification.id,
          departmentId: notification.departmentId,
          postId: notification.postId,
          revision: notification.revision,
          selectionHash: notification.selectionHash
        }
      });
    });
  }
  return { ...campaign, queued: pending.length };
}

export function createNotificationsApp(
  context: NotificationsContext
): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(
    cors({
      origin: [
        env.WEB_ORIGIN,
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://127.0.0.1:8080"
      ]
    })
  );
  app.use(express.json({ limit: "4mb" }));
  app.use(correlationMiddleware());

  app.get("/health", (_request, response) => {
    response.json({
      status: "ok",
      service: "notifications",
      timestamp: new Date().toISOString()
    });
  });
  app.get(
    "/ready",
    asyncHandler(async (_request, response) => {
      await context.prisma.$queryRaw`SELECT 1`;
      response.json({ status: "ready", database: "up" });
    })
  );

  app.post(
    "/internal/notifications",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = InternalNotificationSchema.parse(request.body);
      const now = await context.clock.now();
      const result = await createSingleNotification(context.prisma, context.bus, {
        notificationId: body.notificationId,
        applicationId: body.applicationId,
        channel: body.channel,
        template: body.template,
        revision: body.revision,
        now,
        ...(body.correlationId ? { correlationId: body.correlationId } : {})
      });
      response.status(result.status === "created" ? 201 : 200).json(result);
    })
  );
  app.post(
    "/internal/department-campaign",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = DepartmentCampaignSchema.parse(request.body);
      const now = await context.clock.now();
      const result = await enqueueDepartmentCampaign(context, {
        revision: body.revision,
        reason: body.reason,
        now
      });
      response.status(201).json(result);
    })
  );
  app.post(
    "/internal/receipts",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = ReceiptSchema.parse(request.body);
      const now = await context.clock.now();
      const result = await handleNotificationReceipt(
        context.prisma,
        context.bus,
        {
          ...body,
          now
        }
      );
      // A 202 tells the simulator to retry: the send may still be in flight
      // and the vendor message id has not been persisted yet.
      response.status(result.matched ? 200 : 202).json(result);
    })
  );

  app.use(authMiddleware(env.AUTH_SECRET));

  app.post(
    "/campaigns",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = CampaignSchema.parse(request.body);
      const now = await context.clock.now();
      const result = await createNotificationCampaign(context.prisma, context.bus, {
        template: body.template,
        revision: body.revision,
        channels: body.channels as Channel[],
        now,
        ...(body.applicationIds ? { applicationIds: body.applicationIds } : {})
      });
      response.status(201).json(result);
    })
  );
  app.get(
    "/notifications",
    requireRoles("controller", "admin", "finance"),
    asyncHandler(async (request, response) => {
      const status =
        typeof request.query.status === "string" ? request.query.status : undefined;
      const channel =
        typeof request.query.channel === "string" ? request.query.channel : undefined;
      const template =
        typeof request.query.template === "string" ? request.query.template : undefined;
      const { page, pageSize } = parsePagination(request);
      const where = {
        ...(status ? { status } : {}),
        ...(channel ? { channel } : {}),
        ...(template ? { template } : {})
      };
      const [items, total] = await Promise.all([
        context.prisma.notification.findMany({
          where,
          orderBy: { id: "asc" },
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.notification.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.get(
    "/notifications/summary",
    requireRoles("controller", "admin", "finance"),
    asyncHandler(async (_request, response) => {
      const [total, byStatus, byChannel, byTemplate] = await Promise.all([
        context.prisma.notification.count(),
        context.prisma.notification.groupBy({ by: ["status"], _count: { _all: true } }),
        context.prisma.notification.groupBy({ by: ["channel"], _count: { _all: true } }),
        context.prisma.notification.groupBy({ by: ["template"], _count: { _all: true } })
      ]);
      response.json({
        total,
        byStatus: Object.fromEntries(byStatus.map((row) => [row.status, row._count._all])),
        byChannel: Object.fromEntries(byChannel.map((row) => [row.channel, row._count._all])),
        byTemplate: Object.fromEntries(byTemplate.map((row) => [row.template, row._count._all]))
      });
    })
  );
  app.get(
    "/departments",
    requireRoles("controller", "admin", "department"),
    asyncHandler(async (_request, response) => {
      const departments = await context.prisma.department.findMany({
        include: { posts: true },
        orderBy: { id: "asc" }
      });
      response.json({ items: departments });
    })
  );
  app.get(
    "/department-notifications",
    requireRoles("controller", "admin", "department"),
    asyncHandler(async (request, response) => {
      const revision = Number(request.query.revision ?? 0) || undefined;
      const status =
        typeof request.query.status === "string" ? request.query.status : undefined;
      const where = {
        ...(revision ? { revision } : {}),
        ...(status ? { status } : {})
      };
      const items = await context.prisma.departmentNotification.findMany({
        where,
        orderBy: { id: "asc" },
        take: 200
      });
      response.json({ items, total: items.length });
    })
  );
  app.post(
    "/departments/campaign",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = DepartmentCampaignSchema.parse(request.body);
      const now = await context.clock.now();
      const result = await enqueueDepartmentCampaign(context, {
        revision: body.revision,
        reason: body.reason,
        now
      });
      response.status(201).json(result);
    })
  );

  app.use(errorHandler());
  return app;
}

/**
 * Result events fan out into candidate notifications and signed department
 * deliveries. Every handler is wrapped in the inbox so redelivery is harmless.
 */
export async function startNotificationSubscriptions(
  context: PlatformContext
): Promise<void> {
  const inbox = prismaInboxRepository(context.prisma);

  await context.bus.subscribe(
    "notifications.result-published",
    "result.published",
    async (event) => {
      await withInbox(inbox, "notifications.result-published", event, async () => {
        const payload = event.payload as { revision: number; reason: string };
        const now = await context.clock.now();
        const applicationIds = await listResultRecipients(payload.revision);
        await createNotificationCampaign(context.prisma, context.bus, {
          template: "result_published",
          revision: payload.revision,
          applicationIds,
          channels: ["sms"],
          now,
          correlationId: event.id
        });
        await enqueueDepartmentCampaign(
          { prisma: context.prisma, bus: context.bus, clock: context.clock },
          { revision: payload.revision, reason: payload.reason, now }
        );
      });
    }
  );

  await context.bus.subscribe(
    "notifications.result-revised",
    "result.revised",
    async (event) => {
      await withInbox(inbox, "notifications.result-revised", event, async () => {
        const payload = event.payload as { revision: number; reason: string };
        const now = await context.clock.now();
        const applicationIds = await listResultRecipients(payload.revision);
        await createNotificationCampaign(context.prisma, context.bus, {
          template: "result_revised",
          revision: payload.revision,
          applicationIds,
          channels: ["sms"],
          now,
          correlationId: event.id
        });
        await enqueueDepartmentCampaign(
          { prisma: context.prisma, bus: context.bus, clock: context.clock },
          { revision: payload.revision, reason: payload.reason, now }
        );
      });
    }
  );

  await context.bus.subscribe(
    "notifications.requested",
    "notification.requested",
    async (event) => {
      await withInbox(inbox, "notifications.requested", event, async () => {
        const payload = event.payload as {
          notificationId: string;
          applicationId: string;
          channel: Channel;
          template: string;
          revision: number;
        };
        const now = await context.clock.now();
        await createSingleNotification(context.prisma, context.bus, {
          notificationId: payload.notificationId,
          applicationId: payload.applicationId,
          channel: payload.channel,
          template: payload.template,
          revision: payload.revision,
          now,
          correlationId: event.id
        });
      });
    }
  );

  await context.bus.subscribe(
    "notifications.merit-rebuild",
    "merit.rebuild.requested",
    async (event) => {
      await withInbox(inbox, "notifications.merit-rebuild", event, async () => {
        const payload = event.payload as { revision: number; reason: string };
        const now = await context.clock.now();
        await enqueueDepartmentCampaign(
          { prisma: context.prisma, bus: context.bus, clock: context.clock },
          { revision: payload.revision, reason: payload.reason, now }
        );
      });
    }
  );
}

export { HttpError };
