import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import { withInbox, type EventBus } from "@parikshahub/bus";
import type { Prisma, PrismaClient } from "@parikshahub/db";
import {
  OBJECTION_FEE_PAISE,
  reviseKey,
  type QuestionKey
} from "@parikshahub/domain";
import {
  appendEvent,
  asyncHandler,
  authMiddleware,
  candidateInfo,
  checkPublicationReadiness,
  correlationMiddleware,
  env,
  errorHandler,
  getPayment,
  HttpError,
  internalJson,
  internalOnly,
  latestKeys,
  parsePagination,
  persistResultRevision,
  prismaInboxRepository,
  rebuildLatestResultRevision,
  requireRoles,
  rescoreShift,
  scoreOneSheet,
  toDomainKey,
  type AuthenticatedRequest,
  type PlatformContext
} from "@parikshahub/platform";
import type { TokenPayload } from "@parikshahub/platform";
import { QUEUES } from "@parikshahub/shared";

const KeySchema = z.object({
  shiftId: z.string().min(1),
  status: z.enum(["provisional", "final"]).default("final"),
  reason: z.string().optional(),
  questions: z
    .array(
      z.object({
        questionId: z.number().int().positive(),
        accepted: z.array(z.string().min(1)).min(1),
        dropped: z.boolean().optional()
      })
    )
    .min(1)
});

const ReviseSchema = z.object({
  reason: z.string().min(3),
  status: z.enum(["provisional", "revised", "final"]).default("revised"),
  changes: z
    .array(
      z.object({
        questionId: z.number().int().positive(),
        accepted: z.array(z.string().min(1)).optional(),
        dropped: z.boolean().optional()
      })
    )
    .min(1)
});

const UploadSchema = z.object({
  hubId: z.string().min(1),
  batchId: z.string().min(1),
  total: z.number().int().positive(),
  sheets: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        sheetId: z.string().min(1),
        applicationId: z.string().min(1),
        shiftId: z.string().min(1),
        imageKey: z.string().min(1),
        checksum: z.string().min(1),
        answers: z.record(z.string(), z.string().nullable()).optional(),
        corrupt: z.boolean().optional(),
        corruptReason: z.string().optional()
      })
    )
    .min(1)
});

const AnnounceSchema = z.object({
  announcedAt: z.string().min(1)
});

const PublishSchema = z.object({
  reason: z.string().min(3).default("Results published")
});

const RebuildSchema = z.object({
  replace: z.boolean().default(true)
});

const ReviewSchema = z.object({
  reason: z.string().min(3).default("Manual review"),
  answers: z.record(z.string(), z.string().nullable()).optional()
});

const ObjectionSchema = z.object({
  applicationId: z.string().min(1),
  questionId: z.number().int().positive(),
  shiftId: z.string().min(1),
  paymentId: z.string().min(1),
  amountPaise: z.number().int().positive().optional()
});

const ResolveSchema = z.object({
  upheld: z.boolean(),
  reason: z.string().min(3)
});

export interface ScoringContext {
  prisma: PrismaClient;
  bus: EventBus;
  clock: { now(): Promise<string> };
}

function actorOf(request: express.Request): TokenPayload {
  return (request as AuthenticatedRequest).actor!;
}

function asNumberArray(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((item): item is number => typeof item === "number")
    : [];
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function parseQuestions(value: unknown): QuestionKey[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => {
      if (!item || typeof item !== "object") {
        return undefined;
      }
      const record = item as Record<string, unknown>;
      if (typeof record.questionId !== "number" || !Array.isArray(record.accepted)) {
        return undefined;
      }
      return {
        questionId: record.questionId,
        accepted: record.accepted.filter(
          (answer): answer is string => typeof answer === "string"
        ),
        ...(record.dropped === true ? { dropped: true } : {})
      };
    })
    .filter((item): item is QuestionKey => Boolean(item));
}

async function enqueueRescore(
  bus: EventBus,
  input: { shiftId: string; keyVersionId: string; reason: string; now: string; correlationId: string }
): Promise<void> {
  await bus.enqueue(
    QUEUES.scoring,
    {
      id: randomUUID(),
      kind: "rescore",
      payload: {
        shiftId: input.shiftId,
        keyVersionId: input.keyVersionId,
        reason: input.reason
      },
      correlationId: input.correlationId,
      enqueuedAt: input.now
    },
    { priority: 8 }
  );
}

async function enqueueScoreSheet(
  bus: EventBus,
  input: { sheetId: string; now: string; correlationId: string }
): Promise<void> {
  await bus.enqueue(
    QUEUES.scoring,
    {
      id: randomUUID(),
      kind: "score",
      payload: { sheetId: input.sheetId },
      correlationId: input.correlationId,
      enqueuedAt: input.now
    },
    { priority: 4 }
  );
}

interface UploadSummary {
  hubId: string;
  batchId: string;
  received: number;
  duplicates: number;
  corrupt: number;
  review: number;
  completed: boolean;
  alreadyCompleted: boolean;
}

async function handleUploadBatch(
  context: ScoringContext,
  body: z.infer<typeof UploadSchema>
): Promise<UploadSummary> {
  const now = await context.clock.now();
  const existingBatch = await context.prisma.uploadBatch.findUnique({
    where: { hubId_batchId: { hubId: body.hubId, batchId: body.batchId } }
  });
  if (existingBatch?.completedAt) {
    return {
      hubId: body.hubId,
      batchId: body.batchId,
      received: asStringArray(existingBatch.sheetIds).length,
      duplicates: asStringArray(existingBatch.duplicateSheetIds).length,
      corrupt: asStringArray(existingBatch.corruptSheetIds).length,
      review: 0,
      completed: true,
      alreadyCompleted: true
    };
  }

  const receivedIndices = existingBatch ? asNumberArray(existingBatch.receivedIndices) : [];
  const receivedSet = new Set(receivedIndices);
  const pending = body.sheets.filter((sheet) => !receivedSet.has(sheet.index));
  const sheetIds = existingBatch ? asStringArray(existingBatch.sheetIds) : [];
  const duplicateSheetIds = existingBatch
    ? asStringArray(existingBatch.duplicateSheetIds)
    : [];
  const corruptSheetIds = existingBatch ? asStringArray(existingBatch.corruptSheetIds) : [];
  const latestKeysByShift = await latestKeys(context.prisma);
  let received = 0;
  let duplicates = 0;
  let corrupt = 0;
  let review = 0;
  const scorable: string[] = [];

  await context.prisma.$transaction(
    async (tx) => {
      for (const sheet of pending) {
        const existingSheet = await tx.sheet.findUnique({
          where: { sheetId: sheet.sheetId }
        });
        if (existingSheet) {
          duplicates += 1;
          duplicateSheetIds.push(sheet.sheetId);
          if (existingSheet.checksum !== sheet.checksum) {
            corrupt += 1;
            corruptSheetIds.push(sheet.sheetId);
            await appendEvent(tx, {
              type: "sheet.corrupt",
              producer: "scoring",
              correlationId: `upload_${body.hubId}_${body.batchId}`,
              occurredAt: now,
              payload: {
                sheetId: sheet.sheetId,
                hubId: body.hubId,
                imageKey: sheet.imageKey,
                reason: "checksum_conflict"
              }
            });
          }
          receivedSet.add(sheet.index);
          continue;
        }
        const attendance = await tx.attendance.findUnique({
          where: {
            applicationId_shiftId: {
              applicationId: sheet.applicationId,
              shiftId: sheet.shiftId
            }
          }
        });
        const attendanceConflict = attendance?.present === false;
        const isCorrupt = sheet.corrupt === true;
        const status = isCorrupt
          ? "corrupt"
          : attendanceConflict
            ? "flagged_absent"
            : "uploaded";
        const answers = (sheet.answers ?? {}) as Prisma.InputJsonValue;
        await tx.sheet.create({
          data: {
            id: `sheet_row_${sheet.sheetId}`,
            sheetId: sheet.sheetId,
            hubId: body.hubId,
            batchId: body.batchId,
            applicationId: sheet.applicationId,
            shiftId: sheet.shiftId,
            imageKey: sheet.imageKey,
            checksum: sheet.checksum,
            answers,
            status,
            ...(isCorrupt
              ? { reviewReason: sheet.corruptReason ?? "corrupt_image" }
              : attendanceConflict
                ? { reviewReason: "attendance_conflict" }
                : {}),
            receivedAt: new Date(now)
          }
        });
        sheetIds.push(sheet.sheetId);
        receivedSet.add(sheet.index);
        received += 1;
        if (isCorrupt) {
          corrupt += 1;
          corruptSheetIds.push(sheet.sheetId);
          await appendEvent(tx, {
            type: "sheet.corrupt",
            producer: "scoring",
            correlationId: `upload_${body.hubId}_${body.batchId}`,
            occurredAt: now,
            payload: {
              sheetId: sheet.sheetId,
              hubId: body.hubId,
              imageKey: sheet.imageKey,
              reason: sheet.corruptReason ?? "corrupt_image"
            }
          });
          await appendEvent(tx, {
            type: "sheet.review.required",
            producer: "scoring",
            correlationId: `upload_${body.hubId}_${body.batchId}`,
            occurredAt: now,
            payload: {
              sheetId: sheet.sheetId,
              reason: "corrupt",
              priority: 8
            }
          });
        } else if (attendanceConflict) {
          await appendEvent(tx, {
            type: "sheet.review.required",
            producer: "scoring",
            correlationId: `upload_${body.hubId}_${body.batchId}`,
            occurredAt: now,
            payload: {
              sheetId: sheet.sheetId,
              reason: "attendance_conflict",
              priority: 6
            }
          });
        } else {
          await appendEvent(tx, {
            type: "sheet.uploaded",
            producer: "scoring",
            correlationId: `upload_${body.hubId}_${body.batchId}`,
            occurredAt: now,
            payload: {
              sheetId: sheet.sheetId,
              hubId: body.hubId,
              batchId: body.batchId,
              applicationId: sheet.applicationId,
              shiftId: sheet.shiftId,
              imageKey: sheet.imageKey,
              checksum: sheet.checksum
            }
          });
          if (latestKeysByShift.has(sheet.shiftId)) {
            scorable.push(sheet.sheetId);
          }
        }
      }

      const nextReceivedIndices = [...receivedSet].sort((a, b) => a - b);
      const completed = nextReceivedIndices.length >= body.total;
      const data = {
        receivedIndices: nextReceivedIndices as Prisma.InputJsonValue,
        sheetIds: sheetIds as Prisma.InputJsonValue,
        duplicateSheetIds: duplicateSheetIds as Prisma.InputJsonValue,
        corruptSheetIds: corruptSheetIds as Prisma.InputJsonValue,
        ...(completed ? { completedAt: new Date(now) } : {})
      };
      if (existingBatch) {
        await tx.uploadBatch.update({ where: { id: existingBatch.id }, data });
      } else {
        await tx.uploadBatch.create({
          data: {
            id: `batch_${body.hubId}_${body.batchId}`,
            hubId: body.hubId,
            batchId: body.batchId,
            total: body.total,
            startedAt: new Date(now),
            ...data
          }
        });
      }
    },
    { maxWait: 15_000, timeout: 120_000 }
  );

  for (const sheetId of scorable) {
    await enqueueScoreSheet(context.bus, {
      sheetId,
      now,
      correlationId: `upload_${body.hubId}_${body.batchId}`
    });
  }

  return {
    hubId: body.hubId,
    batchId: body.batchId,
    received,
    duplicates,
    corrupt,
    review,
    completed: receivedIndices.length + received >= body.total,
    alreadyCompleted: false
  };
}

async function visibleRevision(
  context: ScoringContext
): Promise<{
  revision: {
    revision: number;
    announcedAt: Date;
    publishedAt: Date;
    reason: string;
    candidateCount: number;
  };
  visible: boolean;
  now: string;
}> {
  const revision = await context.prisma.resultRevision.findFirst({
    orderBy: { revision: "desc" }
  });
  if (!revision) {
    throw new HttpError(404, "result_not_published", "No result has been published");
  }
  const now = await context.clock.now();
  return {
    revision,
    visible: revision.announcedAt.getTime() <= new Date(now).getTime(),
    now
  };
}

export function createScoringApp(context: ScoringContext): express.Express {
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
  app.use(express.json({ limit: "8mb" }));
  app.use(correlationMiddleware());

  app.get("/health", (_request, response) => {
    response.json({
      status: "ok",
      service: "scoring",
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
    "/internal/uploads/batch",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = UploadSchema.parse(request.body);
      const summary = await handleUploadBatch(context, body);
      response.status(summary.alreadyCompleted ? 200 : 201).json(summary);
    })
  );

  // The notifications service reads result recipients through this endpoint.
  // It never opens the scoring tables directly, and the page size keeps a
  // nine-lakh-candidate result set from becoming one giant response.
  app.get(
    "/internal/results/:revision/recipients",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const revision = Number(request.params.revision);
      if (!Number.isInteger(revision) || revision <= 0) {
        throw new HttpError(400, "invalid_revision", "Revision must be a positive integer");
      }
      const page = Math.max(1, Number(request.query.page ?? 1) || 1);
      const pageSize = Math.min(
        10_000,
        Math.max(1, Number(request.query.pageSize ?? 5_000) || 5_000)
      );
      const where = { revision };
      const [rows, total] = await Promise.all([
        context.prisma.resultRow.findMany({
          where,
          select: { applicationId: true },
          orderBy: { applicationId: "asc" },
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.resultRow.count({ where })
      ]);
      response.json({
        items: rows.map((row) => row.applicationId),
        total,
        page,
        pageSize
      });
    })
  );
  app.get(
    "/internal/results/:revision/top",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const revision = Number(request.params.revision);
      if (!Number.isInteger(revision) || revision <= 0) {
        throw new HttpError(400, "invalid_revision", "Revision must be a positive integer");
      }
      const limit = Math.min(
        1_000,
        Math.max(1, Number(request.query.limit ?? 200) || 200)
      );
      const where = { revision };
      const [rows, total] = await Promise.all([
        context.prisma.resultRow.findMany({
          where,
          select: { applicationId: true, rank: true },
          orderBy: { rank: "asc" },
          take: limit
        }),
        context.prisma.resultRow.count({ where })
      ]);
      response.json({ items: rows, total });
    })
  );

  app.use(authMiddleware(env.AUTH_SECRET));

  app.get(
    "/keys",
    asyncHandler(async (request, response) => {
      const shiftId =
        typeof request.query.shiftId === "string" ? request.query.shiftId : undefined;
      const keys = await context.prisma.answerKey.findMany({
        where: shiftId ? { shiftId } : {},
        orderBy: [{ shiftId: "asc" }, { version: "desc" }]
      });
      response.json({ items: keys });
    })
  );
  app.get(
    "/keys/latest",
    asyncHandler(async (request, response) => {
      const shiftId =
        typeof request.query.shiftId === "string" ? request.query.shiftId : undefined;
      if (!shiftId) {
        throw new HttpError(400, "shift_required", "shiftId is required");
      }
      const key = await context.prisma.answerKey.findFirst({
        where: { shiftId },
        orderBy: { version: "desc" }
      });
      if (!key) {
        throw new HttpError(404, "key_not_found", "No key for this shift");
      }
      response.json(key);
    })
  );
  app.post(
    "/keys",
    requireRoles("controller", "admin", "expert"),
    asyncHandler(async (request, response) => {
      const body = KeySchema.parse(request.body);
      const now = await context.clock.now();
      const latest = await context.prisma.answerKey.findFirst({
        where: { shiftId: body.shiftId },
        orderBy: { version: "desc" }
      });
      const version = (latest?.version ?? 0) + 1;
      const id = `key_${body.shiftId}_v${version}`;
      const key = await context.prisma.$transaction(async (tx) => {
        const created = await tx.answerKey.create({
          data: {
            id,
            shiftId: body.shiftId,
            version,
            status: body.status,
            questions: body.questions as unknown as Prisma.InputJsonValue,
            publishedAt: new Date(now),
            reason: body.reason ?? null
          }
        });
        await appendEvent(tx, {
          type: "key.published",
          producer: "scoring",
          correlationId: id,
          occurredAt: now,
          payload: {
            keyVersionId: id,
            shiftId: body.shiftId,
            version,
            publishedAt: now
          }
        });
        return created;
      });
      response.status(201).json(key);
    })
  );
  app.post(
    "/keys/:keyId/revise",
    requireRoles("controller", "admin", "expert"),
    asyncHandler(async (request, response) => {
      const body = ReviseSchema.parse(request.body);
      const keyRow = await context.prisma.answerKey.findUnique({
        where: { id: String(request.params.keyId) }
      });
      if (!keyRow) {
        throw new HttpError(404, "key_not_found", "Answer key not found");
      }
      const previous = toDomainKey(keyRow);
      const now = await context.clock.now();
      const nextVersion = previous.version + 1;
      const nextId = `key_${previous.shiftId}_v${nextVersion}`;
      const revised = reviseKey(previous, body.changes, {
        id: nextId,
        publishedAt: now,
        reason: body.reason
      });
      const droppedQuestions = revised.questions
        .filter((question) => question.dropped)
        .map((question) => question.questionId);
      const key = await context.prisma.$transaction(async (tx) => {
        const created = await tx.answerKey.create({
          data: {
            id: nextId,
            shiftId: revised.shiftId,
            version: revised.version,
            status: body.status,
            questions: revised.questions as unknown as Prisma.InputJsonValue,
            publishedAt: new Date(now),
            reason: body.reason
          }
        });
        await appendEvent(tx, {
          type: "key.revised",
          producer: "scoring",
          correlationId: nextId,
          occurredAt: now,
          payload: {
            keyVersionId: nextId,
            shiftId: revised.shiftId,
            version: revised.version,
            previousKeyVersionId: previous.id,
            changedQuestions: body.changes.map((change) => change.questionId),
            droppedQuestions,
            reason: body.reason,
            publishedAt: now
          }
        });
        await appendEvent(tx, {
          type: "rescore.requested",
          producer: "scoring",
          correlationId: nextId,
          occurredAt: now,
          payload: {
            keyVersionId: nextId,
            shiftId: revised.shiftId,
            reason: body.reason,
            requestedAt: now
          }
        });
        return created;
      });
      await enqueueRescore(context.bus, {
        shiftId: revised.shiftId,
        keyVersionId: nextId,
        reason: body.reason,
        now,
        correlationId: nextId
      });
      response.status(201).json({ key, questions: revised.questions });
    })
  );

  app.post(
    "/uploads/batch",
    requireRoles("scanner", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = UploadSchema.parse(request.body);
      const summary = await handleUploadBatch(context, body);
      response.status(summary.alreadyCompleted ? 200 : 201).json(summary);
    })
  );
  app.get(
    "/uploads/batches",
    requireRoles("scanner", "controller", "admin", "expert"),
    asyncHandler(async (request, response) => {
      const { page, pageSize } = parsePagination(request);
      const [items, total] = await Promise.all([
        context.prisma.uploadBatch.findMany({
          orderBy: { startedAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.uploadBatch.count()
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.get(
    "/sheets",
    requireRoles("scanner", "controller", "admin", "expert"),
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
        context.prisma.sheet.findMany({
          where,
          orderBy: { sheetId: "asc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
          include: { scores: { orderBy: { scoredAt: "desc" }, take: 1 } }
        }),
        context.prisma.sheet.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.get(
    "/sheets/:sheetId",
    requireRoles("scanner", "controller", "admin", "expert"),
    asyncHandler(async (request, response) => {
      const sheet = await context.prisma.sheet.findUnique({
        where: { sheetId: String(request.params.sheetId) },
        include: { scores: { orderBy: { scoredAt: "desc" } } }
      });
      if (!sheet) {
        throw new HttpError(404, "sheet_not_found", "Sheet not found");
      }
      response.json(sheet);
    })
  );
  app.post(
    "/sheets/:sheetId/review",
    requireRoles("expert", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = ReviewSchema.parse(request.body);
      const sheet = await context.prisma.sheet.findUnique({
        where: { sheetId: String(request.params.sheetId) }
      });
      if (!sheet) {
        throw new HttpError(404, "sheet_not_found", "Sheet not found");
      }
      const now = await context.clock.now();
      await context.prisma.sheet.update({
        where: { id: sheet.id },
        data: {
          ...(body.answers
            ? { answers: body.answers as Prisma.InputJsonValue }
            : {}),
          status: "uploaded",
          reviewReason: null
        }
      });
      const score = await scoreOneSheet(context.prisma, {
        sheetId: sheet.sheetId,
        now
      });
      response.json({ sheetId: sheet.sheetId, score, reason: body.reason });
    })
  );

  app.post(
    "/scoring/run",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = z
        .object({
          shiftId: z.string().min(1),
          keyVersionId: z.string().optional(),
          reason: z.string().default("Full shift rescore")
        })
        .parse(request.body);
      const now = await context.clock.now();
      const key = body.keyVersionId
        ? await context.prisma.answerKey.findUnique({ where: { id: body.keyVersionId } })
        : await context.prisma.answerKey.findFirst({
            where: { shiftId: body.shiftId },
            orderBy: { version: "desc" }
          });
      if (!key) {
        throw new HttpError(404, "key_not_found", "No key for this shift");
      }
      const result = await rescoreShift(context.prisma, {
        shiftId: body.shiftId,
        keyVersionId: key.id,
        reason: body.reason,
        now,
        finalize: true
      });
      response.json(result);
    })
  );
  app.get(
    "/scores",
    requireRoles("controller", "admin", "expert"),
    asyncHandler(async (request, response) => {
      const shiftId =
        typeof request.query.shiftId === "string" ? request.query.shiftId : undefined;
      const { page, pageSize } = parsePagination(request);
      const where = shiftId ? { shiftId } : {};
      const [items, total] = await Promise.all([
        context.prisma.score.findMany({
          where,
          orderBy: { rawMarks: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
          include: { sheet: { select: { sheetId: true } } }
        }),
        context.prisma.score.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );

  app.get(
    "/results/readiness",
    requireRoles("controller", "admin"),
    asyncHandler(async (_request, response) => {
      response.json(await checkPublicationReadiness(context.prisma));
    })
  );
  app.get(
    "/results/announcement",
    asyncHandler(async (_request, response) => {
      const setting = await context.prisma.setting.findUnique({
        where: { key: "results.announcedAt" }
      });
      response.json({
        announcedAt: typeof setting?.value === "string" ? setting.value : null
      });
    })
  );
  app.post(
    "/results/announce",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = AnnounceSchema.parse(request.body);
      const announcedAt = new Date(body.announcedAt);
      if (Number.isNaN(announcedAt.getTime())) {
        throw new HttpError(400, "invalid_time", "announcedAt must be an ISO timestamp");
      }
      const setting = await context.prisma.setting.upsert({
        where: { key: "results.announcedAt" },
        update: { value: announcedAt.toISOString() },
        create: { key: "results.announcedAt", value: announcedAt.toISOString() }
      });
      response.json({ announcedAt: setting.value });
    })
  );
  app.post(
    "/results/publish",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = PublishSchema.parse(request.body);
      const readiness = await checkPublicationReadiness(context.prisma);
      if (!readiness.ok) {
        throw new HttpError(
          409,
          "publication_blocked",
          "Results cannot be published yet",
          readiness
        );
      }
      const now = await context.clock.now();
      const announcement = await context.prisma.setting.findUnique({
        where: { key: "results.announcedAt" }
      });
      if (!announcement) {
        await context.prisma.setting.create({
          data: { key: "results.announcedAt", value: now }
        });
      }
      const revision = await persistResultRevision(context.prisma, {
        reason: body.reason,
        now,
        mode: "initial"
      });
      response.status(revision.created ? 201 : 200).json({ revision, readiness });
    })
  );
  app.post(
    "/results/rebuild",
    requireRoles("controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = RebuildSchema.parse(request.body ?? {});
      const result = await rebuildLatestResultRevision(context.prisma, {
        replace: body.replace
      });
      response.status(result.matches ? 200 : 409).json(result);
    })
  );
  app.get(
    "/results/rankings",
    requireRoles("controller", "admin", "finance"),
    asyncHandler(async (request, response) => {
      const limit = Math.min(200, Math.max(1, Number(request.query.limit ?? 50) || 50));
      const revision = await context.prisma.resultRevision.findFirst({
        orderBy: { revision: "desc" }
      });
      if (!revision) {
        throw new HttpError(404, "result_not_published", "No result has been published");
      }
      const rows = await context.prisma.resultRow.findMany({
        where: { revision: revision.revision },
        orderBy: { rank: "asc" },
        take: limit,
        include: { application: { select: { name: true } } }
      });
      response.json({ revision: revision.revision, announcedAt: revision.announcedAt, items: rows });
    })
  );

  app.get(
    "/results/lookup",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const applicationId =
        typeof request.query.applicationId === "string"
          ? request.query.applicationId
          : actor.sub;
      if (actor.role === "candidate" && actor.sub !== applicationId) {
        throw new HttpError(403, "forbidden", "Candidates may only view their own result");
      }
      const { revision, visible, now } = await visibleRevision(context);
      if (!visible) {
        throw new HttpError(425, "result_not_announced", "Results are not visible yet", {
          announcedAt: revision.announcedAt.toISOString(),
          now
        });
      }
      const row = await context.prisma.resultRow.findUnique({
        where: {
          revision_applicationId: {
            revision: revision.revision,
            applicationId
          }
        }
      });
      if (!row) {
        throw new HttpError(404, "result_not_found", "No result for this application");
      }
      response.json({
        revision: revision.revision,
        announcedAt: revision.announcedAt.toISOString(),
        result: row
      });
    })
  );
  app.get(
    "/results/:applicationId",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const applicationId = String(request.params.applicationId);
      if (actor.role === "candidate" && actor.sub !== applicationId) {
        throw new HttpError(403, "forbidden", "Candidates may only view their own result");
      }
      const { revision, visible, now } = await visibleRevision(context);
      if (!visible) {
        throw new HttpError(425, "result_not_announced", "Results are not visible yet", {
          announcedAt: revision.announcedAt.toISOString(),
          now
        });
      }
      const row = await context.prisma.resultRow.findUnique({
        where: {
          revision_applicationId: { revision: revision.revision, applicationId }
        }
      });
      if (!row) {
        throw new HttpError(404, "result_not_found", "No result for this application");
      }
      response.json({ revision: revision.revision, announcedAt: revision.announcedAt, result: row });
    })
  );
  app.get(
    "/results/:applicationId/explanation",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const applicationId = String(request.params.applicationId);
      if (
        actor.role === "candidate" &&
        actor.sub !== applicationId
      ) {
        throw new HttpError(403, "forbidden", "Candidates may only view their own result");
      }
      const { revision, visible, now } = await visibleRevision(context);
      if (!visible) {
        throw new HttpError(425, "result_not_announced", "Results are not visible yet", {
          announcedAt: revision.announcedAt.toISOString(),
          now
        });
      }
      const row = await context.prisma.resultRow.findUnique({
        where: {
          revision_applicationId: { revision: revision.revision, applicationId }
        }
      });
      if (!row) {
        throw new HttpError(404, "result_not_found", "No result for this application");
      }
      const sheet = await context.prisma.sheet.findUnique({
        where: { sheetId: row.sheetId },
        include: {
          scores: {
            where: { keyVersionId: row.keyVersionId }
          }
        }
      });
      const key = await context.prisma.answerKey.findUnique({
        where: { id: row.keyVersionId }
      });
      const normalisation = await context.prisma.normalisation.findUnique({
        where: { id: row.normalisationVersionId }
      });
      response.json({
        result: row,
        trace: {
          sheet: sheet
            ? {
                sheetId: sheet.sheetId,
                imageKey: sheet.imageKey,
                checksum: sheet.checksum,
                status: sheet.status,
                hubId: sheet.hubId,
                batchId: sheet.batchId
              }
            : null,
          score: sheet?.scores[0] ?? null,
          key: key
            ? {
                id: key.id,
                shiftId: key.shiftId,
                version: key.version,
                status: key.status,
                publishedAt: key.publishedAt
              }
            : null,
          normalisation: normalisation
            ? {
                id: normalisation.id,
                version: normalisation.version,
                computedAt: normalisation.computedAt,
                overallMean: normalisation.overallMean,
                overallStandardDeviation: normalisation.overallStandardDeviation
              }
            : null
        }
      });
    })
  );

  app.post(
    "/objections",
    requireRoles("candidate", "admin"),
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const body = ObjectionSchema.parse(request.body);
      if (actor.role === "candidate" && actor.sub !== body.applicationId) {
        throw new HttpError(403, "forbidden", "Candidates may only file their own objection");
      }
      const payment = await getPayment(body.paymentId);
      if (
        !payment ||
        payment.applicationId !== body.applicationId ||
        payment.purpose !== "objection" ||
        payment.status !== "succeeded"
      ) {
        throw new HttpError(
          400,
          "objection_payment_required",
          "A successful objection payment is required"
        );
      }
      const existing = await context.prisma.objection.findUnique({
        where: {
          applicationId_questionId_shiftId: {
            applicationId: body.applicationId,
            questionId: body.questionId,
            shiftId: body.shiftId
          }
        }
      });
      if (existing) {
        response.json(existing);
        return;
      }
      const now = await context.clock.now();
      const objection = await context.prisma.$transaction(async (tx) => {
        const created = await tx.objection.create({
          data: {
            id: `obj_${randomUUID()}`,
            applicationId: body.applicationId,
            questionId: body.questionId,
            shiftId: body.shiftId,
            paymentId: payment.id,
            amountPaise: body.amountPaise ?? payment.amountPaise,
            status: "filed",
            filedAt: new Date(now)
          }
        });
        await appendEvent(tx, {
          type: "objection.filed",
          producer: "scoring",
          correlationId: created.id,
          occurredAt: now,
          payload: {
            objectionId: created.id,
            applicationId: body.applicationId,
            questionId: body.questionId,
            shiftId: body.shiftId,
            paymentId: payment.id,
            amountPaise: created.amountPaise
          }
        });
        return created;
      });
      response.status(201).json(objection);
    })
  );
  app.get(
    "/objections",
    requireRoles("expert", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const status =
        typeof request.query.status === "string" ? request.query.status : undefined;
      const { page, pageSize } = parsePagination(request);
      const where = status ? { status } : {};
      const [items, total] = await Promise.all([
        context.prisma.objection.findMany({
          where,
          orderBy: { filedAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
          include: { application: { select: { name: true } } }
        }),
        context.prisma.objection.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.post(
    "/objections/:objectionId/resolve",
    requireRoles("expert", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const body = ResolveSchema.parse(request.body);
      const objection = await context.prisma.objection.findUnique({
        where: { id: String(request.params.objectionId) }
      });
      if (!objection) {
        throw new HttpError(404, "objection_not_found", "Objection not found");
      }
      if (objection.status !== "filed") {
        response.json({ objection, alreadyResolved: true });
        return;
      }
      const now = await context.clock.now();
      let refundId: string | undefined;
      let keyRevision: unknown = null;
      let rescore: unknown = null;

      if (body.upheld) {
        const refund = await internalJson<{ outcome: string; refundId?: string }>(
          env.APPLICATIONS_URL,
          "/internal/objection-refund",
          {
            body: {
              applicationId: objection.applicationId,
              objectionId: objection.id,
              paymentId: objection.paymentId,
              amountPaise: objection.amountPaise,
              upheld: true,
              createdAt: now
            },
            correlationId: objection.id
          }
        );
        refundId = refund.refundId;

        const latestKey = await context.prisma.answerKey.findFirst({
          where: { shiftId: objection.shiftId },
          orderBy: { version: "desc" }
        });
        if (latestKey) {
          const previous = toDomainKey(latestKey);
          const nextVersion = previous.version + 1;
          const nextId = `key_${objection.shiftId}_v${nextVersion}`;
          const revised = reviseKey(
            previous,
            [{ questionId: objection.questionId, dropped: true }],
            {
              id: nextId,
              publishedAt: now,
              reason: `Objection upheld: ${body.reason}`
            }
          );
          const created = await context.prisma.$transaction(async (tx) => {
            const key = await tx.answerKey.create({
              data: {
                id: nextId,
                shiftId: revised.shiftId,
                version: revised.version,
                status: "revised",
                questions: revised.questions as unknown as Prisma.InputJsonValue,
                publishedAt: new Date(now),
                reason: body.reason
              }
            });
            await appendEvent(tx, {
              type: "key.revised",
              producer: "scoring",
              correlationId: objection.id,
              occurredAt: now,
              payload: {
                keyVersionId: nextId,
                shiftId: revised.shiftId,
                version: revised.version,
                previousKeyVersionId: previous.id,
                changedQuestions: [objection.questionId],
                droppedQuestions: [objection.questionId],
                reason: body.reason,
                publishedAt: now
              }
            });
            await appendEvent(tx, {
              type: "rescore.requested",
              producer: "scoring",
              correlationId: objection.id,
              occurredAt: now,
              payload: {
                keyVersionId: nextId,
                shiftId: revised.shiftId,
                reason: `Objection upheld: ${body.reason}`,
                requestedAt: now
              }
            });
            return key;
          });
          keyRevision = created;
          rescore = await rescoreShift(context.prisma, {
            shiftId: objection.shiftId,
            keyVersionId: nextId,
            reason: `Objection upheld: ${body.reason}`,
            now,
            finalize: true
          });
        }
      }

      const resolved = await context.prisma.$transaction(async (tx) => {
        const updated = await tx.objection.update({
          where: { id: objection.id },
          data: {
            status: body.upheld ? "upheld" : "rejected",
            resolvedAt: new Date(now),
            refundId: refundId ?? null,
            reason: body.reason
          }
        });
        await appendEvent(tx, {
          type: "objection.resolved",
          producer: "scoring",
          correlationId: objection.id,
          occurredAt: now,
          payload: {
            objectionId: objection.id,
            applicationId: objection.applicationId,
            upheld: body.upheld,
            ...(refundId ? { refundId } : {}),
            resolvedAt: now
          }
        });
        return updated;
      });
      response.json({ objection: resolved, keyRevision, rescore });
    })
  );

  app.use(errorHandler());
  return app;
}

/**
 * Late attendance is authoritative. If attendance arrives after a sheet was
 * uploaded (or even scored), the sheet is flagged absent and its score is
 * removed. Correcting attendance later restores the sheet and re-queues it.
 */
export async function startScoringSubscriptions(
  context: PlatformContext
): Promise<void> {
  const inbox = prismaInboxRepository(context.prisma);
  await context.bus.subscribe(
    "scoring.attendance-recorded",
    "attendance.recorded",
    async (event) => {
      await withInbox(inbox, "scoring.attendance-recorded", event, async () => {
        const payload = event.payload as {
          applicationId: string;
          shiftId: string;
          present: boolean;
        };
        const sheets = await context.prisma.sheet.findMany({
          where: {
            applicationId: payload.applicationId,
            shiftId: payload.shiftId
          }
        });
        if (sheets.length === 0) {
          return;
        }
        const now = await context.clock.now();
        if (!payload.present) {
          await context.prisma.$transaction(async (tx) => {
            for (const sheet of sheets) {
              await tx.sheet.update({
                where: { id: sheet.id },
                data: { status: "flagged_absent", reviewReason: "attendance_conflict" }
              });
              await tx.score.deleteMany({ where: { sheetId: sheet.id } });
            }
          });
          return;
        }
        const keys = await latestKeys(context.prisma);
        for (const sheet of sheets) {
          if (sheet.status !== "flagged_absent") {
            continue;
          }
          await context.prisma.sheet.update({
            where: { id: sheet.id },
            data: { status: "uploaded", reviewReason: null }
          });
          if (keys.has(payload.shiftId)) {
            await enqueueScoreSheet(context.bus, {
              sheetId: sheet.sheetId,
              now,
              correlationId: event.id
            });
          }
        }
      });
    }
  );
}

export { OBJECTION_FEE_PAISE, asStringArray, parseQuestions };
