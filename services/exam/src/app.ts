import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import { withInbox, type EventBus } from "@parikshahub/bus";
import type { PrismaClient } from "@parikshahub/db";
import {
  BULK_PRIORITY,
  PHOTO_PRIORITY,
  REISSUE_PRIORITY,
  verifyCardToken,
  type AccessibilityNeed
} from "@parikshahub/domain";
import {
  admitCardQueuePriority,
  appendEvent,
  asyncHandler,
  authMiddleware,
  cancelCentreAndReissue,
  correlationIdOf,
  correlationMiddleware,
  enqueueAdmitCardJob,
  ensureAdmitCardPdf,
  env,
  errorHandler,
  generateAdmitCard,
  HttpError,
  internalOnly,
  parsePagination,
  prismaInboxRepository,
  requireRoles,
  runAllocation,
  startService,
  type AuthenticatedRequest,
  type ObjectStore,
  type PlatformContext
} from "@parikshahub/platform";
import type { TokenPayload } from "@parikshahub/platform";
import { QUEUES } from "@parikshahub/shared";

const AllocationSchema = z.object({
  shiftId: z.string().default("shift-1"),
  reason: z.enum(["initial", "rerun", "centre_cancelled"]).default("initial")
});

const CentreSchema = z.object({
  id: z.string().min(1),
  districtId: z.string().min(1),
  name: z.string().min(1),
  seats: z.number().int().positive(),
  accessibleSeats: z.number().int().nonnegative().default(0),
  scribeSeats: z.number().int().nonnegative().default(0)
});

const BatchSchema = z.object({
  shiftId: z.string().default("shift-1"),
  priority: z.number().int().nonnegative().default(BULK_PRIORITY),
  applicationIds: z.array(z.string()).optional()
});

const RegenerateSchema = z.object({
  applicationId: z.string().min(1),
  reason: z.enum(["photo_update", "reissue", "centre_cancelled"]).default("photo_update")
});

const AttendanceSchema = z.object({
  centreId: z.string().min(1),
  shiftId: z.string().min(1),
  records: z
    .array(
      z.object({
        applicationId: z.string().min(1),
        present: z.boolean()
      })
    )
    .min(1)
});

export interface ExamContext {
  prisma: PrismaClient;
  bus: EventBus;
  store: ObjectStore;
  clock: { now(): Promise<string> };
}

function actorOf(request: express.Request): TokenPayload {
  return (request as AuthenticatedRequest).actor!;
}

function canViewCandidate(actor: TokenPayload, applicationId: string): boolean {
  return (
    actor.role !== "candidate" ||
    actor.sub === applicationId
  );
}

function asAccessibility(value: string): AccessibilityNeed {
  return value === "ground_floor" || value === "scribe" ? value : "none";
}

export async function queueBulkCards(
  context: ExamContext,
  input: { shiftId: string; priority?: number; applicationIds?: string[]; now: string }
): Promise<{ batchId: string; queued: number }> {
  const batchId = `batch_${randomUUID()}`;
  const allocations = await context.prisma.allocation.findMany({
    where: {
      shiftId: input.shiftId,
      ...(input.applicationIds ? { applicationId: { in: input.applicationIds } } : {})
    },
    orderBy: { applicationId: "asc" }
  });
  const priority = input.priority ?? BULK_PRIORITY;
  const jobs: Array<{ applicationId: string; version: number; reason: string }> = [];
  for (const allocation of allocations) {
    const latest = await context.prisma.admitCard.findFirst({
      where: { applicationId: allocation.applicationId },
      orderBy: { version: "desc" }
    });
    const pending = await context.prisma.admitCardJob.findFirst({
      where: { applicationId: allocation.applicationId, status: "pending" },
      orderBy: { version: "desc" }
    });
    if (pending) {
      continue;
    }
    const version = (latest?.version ?? 0) + 1;
    await context.prisma.admitCardJob.upsert({
      where: {
        applicationId_version: { applicationId: allocation.applicationId, version }
      },
      update: { priority, reason: "bulk", status: "pending" },
      create: {
        id: `job_${allocation.applicationId}_v${version}`,
        applicationId: allocation.applicationId,
        version,
        priority,
        reason: "bulk",
        status: "pending"
      }
    });
    jobs.push({ applicationId: allocation.applicationId, version, reason: "bulk" });
    await enqueueAdmitCardJob(context.bus, {
      applicationId: allocation.applicationId,
      version,
      priority,
      reason: "bulk",
      correlationId: batchId,
      now: input.now
    });
  }

  await context.prisma.$transaction(async (tx) => {
    await appendEvent(tx, {
      type: "admitcard.batch.requested",
      producer: "exam",
      correlationId: batchId,
      occurredAt: input.now,
      payload: {
        batchId,
        shiftId: input.shiftId,
        priority,
        applicationIds: jobs.map((job) => job.applicationId)
      }
    });
  });
  return { batchId, queued: jobs.length };
}

export async function queueRegeneration(
  context: ExamContext,
  input: { applicationId: string; reason: "photo_update" | "reissue" | "centre_cancelled"; now: string }
): Promise<{ applicationId: string; version: number; queued: boolean }> {
  const latest = await context.prisma.admitCard.findFirst({
    where: { applicationId: input.applicationId },
    orderBy: { version: "desc" }
  });
  const pending = await context.prisma.admitCardJob.findFirst({
    where: { applicationId: input.applicationId, status: "pending" },
    orderBy: { version: "desc" }
  });
  if (pending) {
    return { applicationId: input.applicationId, version: pending.version, queued: false };
  }
  const version = (latest?.version ?? 0) + 1;
  const priority =
    input.reason === "centre_cancelled"
      ? REISSUE_PRIORITY
      : input.reason === "photo_update"
        ? PHOTO_PRIORITY
        : REISSUE_PRIORITY;
  await context.prisma.admitCardJob.upsert({
    where: { applicationId_version: { applicationId: input.applicationId, version } },
    update: { priority, reason: input.reason, status: "pending" },
    create: {
      id: `job_${input.applicationId}_v${version}`,
      applicationId: input.applicationId,
      version,
      priority,
      reason: input.reason,
      status: "pending"
    }
  });
  await enqueueAdmitCardJob(context.bus, {
    applicationId: input.applicationId,
    version,
    priority,
    reason: input.reason,
    now: input.now
  });
  return { applicationId: input.applicationId, version, queued: true };
}

export function createExamApp(context: ExamContext): express.Express {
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
  app.use(express.json({ limit: "2mb" }));
  app.use(correlationMiddleware());

  app.get("/health", (_request, response) => {
    response.json({
      status: "ok",
      service: "exam",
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

  app.get(
    "/admitcards/verify",
    asyncHandler(async (request, response) => {
      const token = typeof request.query.token === "string" ? request.query.token : "";
      if (!token) {
        throw new HttpError(400, "token_required", "token query parameter is required");
      }
      const cardId = token.split(".")[0] ?? "";
      const card = await context.prisma.admitCard.findUnique({ where: { id: cardId } });
      if (!card) {
        response.status(404).json({ status: "unknown" });
        return;
      }
      const verification = verifyCardToken(
        env.ADMIT_CARD_SECRET,
        [
          {
            id: card.id,
            applicationId: card.applicationId,
            version: card.version,
            status: card.status as "pending" | "ready" | "failed" | "invalid",
            centreId: card.centreId,
            districtId: card.districtId,
            shiftId: card.shiftId,
            photoVersion: card.photoVersion,
            qrToken: card.qrToken,
            accessibility: asAccessibility(card.accessibility)
          }
        ],
        token
      );
      const allocation = await context.prisma.allocation.findUnique({
        where: { applicationId: card.applicationId }
      });
      const centre = await context.prisma.centre.findUnique({
        where: { id: card.centreId }
      });
      const name = card.candidateName || "Unknown";
      const maskedName =
        name.split(" ").length > 1
          ? `${name.split(" ")[0]} ${name.split(" ").slice(-1)[0]![0]}.`
          : name;
      response.status(verification === "unknown" ? 404 : 200).json({
        status: verification,
        admitCardId: card.id,
        version: card.version,
        applicationId: card.applicationId,
        candidateName: maskedName,
        centreName: centre?.name ?? card.centreId,
        centreId: card.centreId,
        shiftId: card.shiftId,
        seatNumber: allocation?.seatNumber ?? null,
        issuedAt: card.issuedAt?.toISOString() ?? null
      });
    })
  );

  app.post(
    "/internal/admitcards/regenerate",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = RegenerateSchema.parse(request.body);
      const now = await context.clock.now();
      const result = await queueRegeneration(context, {
        applicationId: body.applicationId,
        reason: body.reason,
        now
      });
      response.status(202).json(result);
    })
  );
  app.post(
    "/internal/admitcards/generate",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = z
        .object({ applicationId: z.string().min(1), version: z.number().int().positive() })
        .parse(request.body);
      const now = await context.clock.now();
      const result = await generateAdmitCard(
        {
          prisma: context.prisma,
          store: context.store,
          bus: context.bus,
          now,
          secret: env.ADMIT_CARD_SECRET
        },
        body
      );
      response.json(result);
    })
  );

  app.use(authMiddleware(env.AUTH_SECRET));

  app.get(
    "/admitcards",
    requireRoles("controller", "admin", "finance", "scanner"),
    asyncHandler(async (request, response) => {
      const status =
        typeof request.query.status === "string" ? request.query.status : undefined;
      const shiftId =
        typeof request.query.shiftId === "string" ? request.query.shiftId : undefined;
      const { page, pageSize } = parsePagination(request);
      const where = {
        ...(status ? { status } : {}),
        ...(shiftId ? { shiftId } : {})
      };
      const [items, total] = await Promise.all([
        context.prisma.admitCard.findMany({
          where,
          orderBy: [{ applicationId: "asc" }, { version: "desc" }],
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.admitCard.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );

  app.get(
    "/shifts",
    asyncHandler(async (_request, response) => {
      const shifts = await context.prisma.shift.findMany({ orderBy: { id: "asc" } });
      response.json({ items: shifts });
    })
  );
  app.post(
    "/shifts",
    requireRoles("admin", "controller"),
    asyncHandler(async (request, response) => {
      const body = z
        .object({
          id: z.string().min(1),
          paperCode: z.string().min(1),
          startsAt: z.string().min(1)
        })
        .parse(request.body);
      const shift = await context.prisma.shift.upsert({
        where: { id: body.id },
        update: { paperCode: body.paperCode, startsAt: new Date(body.startsAt) },
        create: { id: body.id, paperCode: body.paperCode, startsAt: new Date(body.startsAt) }
      });
      response.status(201).json(shift);
    })
  );

  app.get(
    "/centres",
    asyncHandler(async (_request, response) => {
      const centres = await context.prisma.centre.findMany({ orderBy: { id: "asc" } });
      response.json({ items: centres });
    })
  );
  app.post(
    "/centres",
    requireRoles("admin", "controller"),
    asyncHandler(async (request, response) => {
      const body = CentreSchema.parse(request.body);
      const centre = await context.prisma.centre.upsert({
        where: { id: body.id },
        update: {
          districtId: body.districtId,
          name: body.name,
          seats: body.seats,
          accessibleSeats: body.accessibleSeats,
          scribeSeats: body.scribeSeats
        },
        create: body
      });
      response.status(201).json(centre);
    })
  );

  app.get(
    "/allocations/runs",
    requireRoles("controller", "admin", "finance"),
    asyncHandler(async (request, response) => {
      const { page, pageSize } = parsePagination(request);
      const [items, total] = await Promise.all([
        context.prisma.allocationRun.findMany({
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.allocationRun.count()
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.get(
    "/allocations",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const shiftId =
        typeof request.query.shiftId === "string" ? request.query.shiftId : undefined;
      const centreId =
        typeof request.query.centreId === "string" ? request.query.centreId : undefined;
      const where = {
        ...(shiftId ? { shiftId } : {}),
        ...(centreId ? { centreId } : {}),
        ...(actor.role === "candidate" ? { applicationId: actor.sub } : {})
      };
      const { page, pageSize } = parsePagination(request);
      const [items, total] = await Promise.all([
        context.prisma.allocation.findMany({
          where,
          orderBy: [{ centreId: "asc" }, { seatNumber: "asc" }],
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.allocation.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.post(
    "/allocations/run",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = AllocationSchema.parse(request.body);
      const summary = await runAllocation(context.prisma, {
        shiftId: body.shiftId,
        reason: body.reason
      });
      response.status(201).json({
        runId: summary.runId,
        shiftId: summary.shiftId,
        inputHash: summary.inputHash,
        assigned: summary.assigned,
        unallocated: summary.unallocated,
        unallocatedCandidates: summary.unallocatedCandidates.slice(0, 50)
      });
    })
  );
  app.post(
    "/centres/:centreId/cancel",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const now = await context.clock.now();
      const summary = await cancelCentreAndReissue(
        context.prisma,
        context.bus,
        { centreId: String(request.params.centreId), now }
      );
      response.status(201).json(summary);
    })
  );

  app.post(
    "/admitcards/batch",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = BatchSchema.parse(request.body);
      const now = await context.clock.now();
      const result = await queueBulkCards(context, {
        shiftId: body.shiftId,
        priority: body.priority,
        now,
        ...(body.applicationIds ? { applicationIds: body.applicationIds } : {})
      });
      response.status(202).json(result);
    })
  );
  app.post(
    "/admitcards/:applicationId/regenerate",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const now = await context.clock.now();
      const result = await queueRegeneration(context, {
        applicationId: String(request.params.applicationId),
        reason: "reissue",
        now
      });
      response.status(202).json(result);
    })
  );

  app.get(
    "/admitcards/:applicationId/status",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const applicationId = String(request.params.applicationId);
      if (!canViewCandidate(actor, applicationId)) {
        throw new HttpError(403, "forbidden", "Not allowed to view this admit card");
      }
      const [cards, jobs] = await Promise.all([
        context.prisma.admitCard.findMany({
          where: { applicationId },
          orderBy: { version: "desc" }
        }),
        context.prisma.admitCardJob.findMany({
          where: { applicationId },
          orderBy: { version: "desc" }
        })
      ]);
      response.json({
        applicationId,
        latest: cards[0] ?? null,
        cards,
        jobs
      });
    })
  );

  app.get(
    "/admitcards/:applicationId/download",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const applicationId = String(request.params.applicationId);
      if (!canViewCandidate(actor, applicationId)) {
        throw new HttpError(403, "forbidden", "Not allowed to download this admit card");
      }
      const card = await context.prisma.admitCard.findFirst({
        where: { applicationId, status: "ready" },
        orderBy: { version: "desc" }
      });
      if (!card?.objectKey) {
        throw new HttpError(404, "admit_card_not_ready", "No ready admit card");
      }
      const now = await context.clock.now();
      const { objectKey } = await ensureAdmitCardPdf(
        {
          prisma: context.prisma,
          store: context.store,
          bus: context.bus,
          now,
          secret: env.ADMIT_CARD_SECRET
        },
        card.id
      );
      const object = await context.store.get(objectKey);
      response.setHeader("content-type", object.contentType ?? "application/pdf");
      response.setHeader(
        "content-disposition",
        `attachment; filename="${card.id}.pdf"`
      );
      if (object.contentLength) {
        response.setHeader("content-length", String(object.contentLength));
      }
      object.body.pipe(response);
    })
  );

  app.post(
    "/attendance",
    requireRoles("scanner", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = AttendanceSchema.parse(request.body);
      const now = await context.clock.now();
      let recorded = 0;
      await context.prisma.$transaction(async (tx) => {
        for (const record of body.records) {
          const allocation = await tx.allocation.findUnique({
            where: { applicationId: record.applicationId }
          });
          if (!allocation || allocation.centreId !== body.centreId || allocation.shiftId !== body.shiftId) {
            continue;
          }
          await tx.attendance.upsert({
            where: {
              applicationId_shiftId: {
                applicationId: record.applicationId,
                shiftId: body.shiftId
              }
            },
            update: { present: record.present, centreId: body.centreId, receivedAt: new Date(now) },
            create: {
              id: `att_${record.applicationId}_${body.shiftId}`,
              centreId: body.centreId,
              shiftId: body.shiftId,
              applicationId: record.applicationId,
              present: record.present,
              receivedAt: new Date(now)
            }
          });
          recorded += 1;
          await appendEvent(tx, {
            type: "attendance.recorded",
            producer: "exam",
            correlationId: `attendance_${body.centreId}_${body.shiftId}`,
            occurredAt: now,
            payload: {
              centreId: body.centreId,
              shiftId: body.shiftId,
              applicationId: record.applicationId,
              present: record.present,
              receivedAt: now
            }
          });
        }
      });
      response.status(201).json({ recorded, requested: body.records.length });
    })
  );
  app.get(
    "/attendance",
    requireRoles("scanner", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const centreId =
        typeof request.query.centreId === "string" ? request.query.centreId : undefined;
      const shiftId =
        typeof request.query.shiftId === "string" ? request.query.shiftId : undefined;
      const items = await context.prisma.attendance.findMany({
        where: {
          ...(centreId ? { centreId } : {}),
          ...(shiftId ? { shiftId } : {})
        },
        orderBy: { applicationId: "asc" },
        take: 500
      });
      response.json({ items, total: items.length });
    })
  );

  app.use(errorHandler());
  return app;
}

/**
 * Wires the exam service's event subscriptions. Photo updates create a new card
 * version at high priority; a completed allocation creates the bulk batch.
 */
export async function startExamSubscriptions(
  context: PlatformContext
): Promise<void> {
  const inbox = prismaInboxRepository(context.prisma);

  await context.bus.subscribe(
    "exam.photo-updated",
    "application.photo.updated",
    async (event) => {
      await withInbox(inbox, "exam.photo-updated", event, async () => {
        const payload = event.payload as { applicationId: string };
        const now = await context.clock.now();
        await queueRegeneration(
          {
            prisma: context.prisma,
            bus: context.bus,
            store: context.store,
            clock: context.clock
          },
          { applicationId: payload.applicationId, reason: "photo_update", now }
        );
      });
    }
  );

  await context.bus.subscribe(
    "exam.allocation-completed",
    "allocation.completed",
    async (event) => {
      await withInbox(inbox, "exam.allocation-completed", event, async () => {
        const payload = event.payload as { shiftId: string };
        const now = await context.clock.now();
        await queueBulkCards(
          {
            prisma: context.prisma,
            bus: context.bus,
            store: context.store,
            clock: context.clock
          },
          { shiftId: payload.shiftId, now }
        );
      });
    }
  );
}

export { admitCardQueuePriority, QUEUES, startService, correlationIdOf };
