import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import type { EventBus } from "@parikshahub/bus";
import type { Prisma, PrismaClient } from "@parikshahub/db";
import {
  applyPaymentCallback,
  EXAM_FEE_PAISE,
  OBJECTION_FEE_PAISE,
  refundObjectionFee,
  type FeeLedgerState,
  type PaymentPurpose
} from "@parikshahub/domain";
import {
  appendEvent,
  asyncHandler,
  authMiddleware,
  correlationIdOf,
  correlationMiddleware,
  env,
  errorHandler,
  HttpError,
  internalJson,
  internalOnly,
  parsePagination,
  requireRoles,
  type AuthenticatedRequest
} from "@parikshahub/platform";
import type { TokenPayload } from "@parikshahub/platform";

const CallbackSchema = z.object({
  gatewayPaymentId: z.string().min(1),
  applicationId: z.string().min(1),
  amountPaise: z.number().int().positive(),
  status: z.enum(["succeeded", "failed"]),
  receivedAt: z.string().optional(),
  purpose: z.enum(["exam", "objection"]).optional()
});

const ApplicationSchema = z.object({
  name: z.string().min(1),
  dateOfBirth: z.string().min(1),
  phone: z.string().min(1),
  email: z.string().min(3),
  districtPreferences: z.array(z.string().min(1)).min(1).max(3),
  accessibility: z.enum(["none", "ground_floor", "scribe"]).default("none"),
  category: z.string().default("general")
});

const InternalApplicationSchema = ApplicationSchema.extend({
  id: z.string().min(1),
  applicantId: z.string().optional(),
  feeStatus: z.enum(["pending", "paid", "waived"]).default("paid"),
  submittedAt: z.string().optional()
});

const RefundSchema = z.object({
  applicationId: z.string().min(1),
  objectionId: z.string().min(1),
  paymentId: z.string().min(1),
  amountPaise: z.number().int().positive(),
  upheld: z.boolean(),
  createdAt: z.string().optional()
});

export interface ApplicationsContext {
  prisma: PrismaClient;
  bus: EventBus;
  clock: { now(): Promise<string> };
}

function actorOf(request: express.Request): TokenPayload {
  return (request as AuthenticatedRequest).actor!;
}

function canViewApplication(
  actor: TokenPayload,
  application: { id: string; applicantId: string }
): boolean {
  return (
    actor.role === "admin" ||
    actor.role === "finance" ||
    actor.role === "controller" ||
    actor.sub === application.id ||
    actor.sub === application.applicantId
  );
}

function iso(value: Date | null | undefined): string | undefined {
  return value ? value.toISOString() : undefined;
}

async function loadLedger(
  tx: Prisma.TransactionClient,
  applicationId: string
): Promise<FeeLedgerState> {
  const [payments, refunds, waiver] = await Promise.all([
    tx.feePayment.findMany({ where: { applicationId } }),
    tx.feeRefund.findMany({ where: { applicationId } }),
    tx.feeWaiver.findUnique({ where: { applicationId } })
  ]);
  return {
    payments: payments.map((payment) => ({
      id: payment.id,
      applicationId: payment.applicationId,
      gatewayPaymentId: payment.gatewayPaymentId,
      purpose: payment.purpose as PaymentPurpose,
      amountPaise: payment.amountPaise,
      status: payment.status as FeeLedgerState["payments"][number]["status"],
      receivedAt: payment.receivedAt.toISOString(),
      updatedAt: payment.updatedAt.toISOString()
    })),
    refunds: refunds.map((refund) => ({
      id: refund.id,
      applicationId: refund.applicationId,
      objectionId: refund.objectionId,
      paymentId: refund.paymentId,
      amountPaise: refund.amountPaise,
      createdAt: refund.createdAt.toISOString()
    })),
    waivedApplications: waiver ? [waiver.applicationId] : []
  };
}

async function applyCallback(
  context: ApplicationsContext,
  body: z.infer<typeof CallbackSchema>,
  correlationId: string
): Promise<{
  outcome: string;
  paymentId?: string;
  applicationId: string;
  feeStatus?: string;
}> {
  const now = body.receivedAt ?? (await context.clock.now());
  return context.prisma.$transaction(
    async (tx) => {
      const application = await tx.application.findUnique({
        where: { id: body.applicationId }
      });
      if (!application) {
        throw new HttpError(404, "application_not_found", "Application not found");
      }
      const ledger = await loadLedger(tx, body.applicationId);
      const result = applyPaymentCallback(ledger, {
        gatewayPaymentId: body.gatewayPaymentId,
        applicationId: body.applicationId,
        amountPaise: body.amountPaise,
        status: body.status,
        receivedAt: now,
        purpose: body.purpose ?? "exam"
      });
      if (result.outcome !== "accepted" || !result.paymentId) {
        return {
          outcome: result.outcome,
          applicationId: body.applicationId,
          feeStatus: application.feeStatus
        };
      }
      const payment = result.state.payments.find(
        (candidate) => candidate.id === result.paymentId
      );
      if (!payment) {
        return {
          outcome: result.outcome,
          applicationId: body.applicationId,
          feeStatus: application.feeStatus
        };
      }
      await tx.feePayment.upsert({
        where: { gatewayPaymentId: payment.gatewayPaymentId },
        update: {
          amountPaise: payment.amountPaise,
          status: payment.status,
          purpose: payment.purpose,
          receivedAt: new Date(payment.receivedAt),
          updatedAt: new Date(payment.updatedAt)
        },
        create: {
          id: payment.id,
          applicationId: payment.applicationId,
          gatewayPaymentId: payment.gatewayPaymentId,
          purpose: payment.purpose,
          amountPaise: payment.amountPaise,
          status: payment.status,
          receivedAt: new Date(payment.receivedAt),
          updatedAt: new Date(payment.updatedAt)
        }
      });
      let feeStatus = application.feeStatus;
      if (payment.purpose === "exam" && payment.status === "succeeded") {
        feeStatus = "paid";
        await tx.application.update({
          where: { id: application.id },
          data: { feeStatus: "paid", status: "fee_paid" }
        });
        await appendEvent(tx, {
          type: "application.fee.confirmed",
          producer: "applications",
          correlationId,
          occurredAt: now,
          payload: {
            applicationId: application.id,
            gatewayPaymentId: payment.gatewayPaymentId,
            amountPaise: payment.amountPaise,
            confirmedAt: now
          }
        });
      }
      return {
        outcome: result.outcome,
        paymentId: payment.id,
        applicationId: application.id,
        feeStatus
      };
    },
    { isolationLevel: "Serializable", maxWait: 10_000, timeout: 30_000 }
  );
}

export function createApplicationsApp(context: ApplicationsContext): express.Express {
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
      service: "applications",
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
    "/fees/callback",
    asyncHandler(async (request, response) => {
      const body = CallbackSchema.parse(request.body);
      const result = await applyCallback(context, body, correlationIdOf(request));
      response.status(result.outcome === "accepted" ? 201 : 200).json(result);
    })
  );
  app.post(
    "/payments/callback",
    asyncHandler(async (request, response) => {
      const body = CallbackSchema.parse(request.body);
      const result = await applyCallback(context, body, correlationIdOf(request));
      response.status(result.outcome === "accepted" ? 201 : 200).json(result);
    })
  );

  app.post(
    "/internal/applications",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = InternalApplicationSchema.parse(request.body);
      const submittedAt = body.submittedAt
        ? new Date(body.submittedAt)
        : new Date(await context.clock.now());
      const application = await context.prisma.$transaction(async (tx) => {
        const created = await tx.application.create({
          data: {
            id: body.id,
            applicantId: body.applicantId ?? body.id,
            name: body.name,
            dateOfBirth: new Date(body.dateOfBirth),
            phone: body.phone,
            email: body.email,
            category: body.category,
            districtPreferences: body.districtPreferences,
            accessibility: body.accessibility,
            photoVersion: 1,
            status: body.feeStatus === "paid" ? "fee_paid" : "submitted",
            feeStatus: body.feeStatus,
            submittedAt
          }
        });
        if (body.feeStatus === "paid") {
          await tx.feePayment.create({
            data: {
              id: `pay_internal_${body.id}`,
              applicationId: body.id,
              gatewayPaymentId: `gw_internal_${body.id}`,
              purpose: "exam",
              amountPaise: EXAM_FEE_PAISE,
              status: "succeeded",
              receivedAt: submittedAt,
              updatedAt: submittedAt
            }
          });
        }
        if (body.feeStatus === "waived") {
          await tx.feeWaiver.create({
            data: { applicationId: body.id, reason: "Scenario waiver" }
          });
        }
        await appendEvent(tx, {
          type: "application.submitted",
          producer: "applications",
          correlationId: `application_${body.id}`,
          occurredAt: submittedAt.toISOString(),
          payload: {
            applicationId: body.id,
            applicantId: created.applicantId,
            submittedAt: submittedAt.toISOString(),
            districtPreferences: body.districtPreferences,
            accessibility: body.accessibility
          }
        });
        return created;
      });
      response.status(201).json(application);
    })
  );

  app.post(
    "/internal/objection-refund",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const body = RefundSchema.parse(request.body);
      const createdAt = body.createdAt ?? (await context.clock.now());
      const result = await context.prisma.$transaction(async (tx) => {
        const ledger = await loadLedger(tx, body.applicationId);
        const refund = refundObjectionFee(ledger, {
          applicationId: body.applicationId,
          objectionId: body.objectionId,
          paymentId: body.paymentId,
          amountPaise: body.amountPaise,
          upheld: body.upheld,
          createdAt
        });
        if (refund.outcome === "refunded" && refund.refundId) {
          await tx.feeRefund.create({
            data: {
              id: refund.refundId,
              applicationId: body.applicationId,
              objectionId: body.objectionId,
              paymentId: body.paymentId,
              amountPaise: body.amountPaise,
              createdAt: new Date(createdAt)
            }
          });
          await tx.feePayment.update({
            where: { id: body.paymentId },
            data: { status: "refunded", updatedAt: new Date(createdAt) }
          });
        }
        return refund;
      });
      response.json({ outcome: result.outcome, refundId: result.refundId });
    })
  );

  // Service-to-service directory reads. These endpoints are the only way the
  // allocation, admit-card, scoring and notification services learn about an
  // application; none of them reads the applications tables directly.
  app.get(
    "/internal/applications/ids",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const page = Math.max(1, Number(request.query.page ?? 1) || 1);
      const pageSize = Math.min(
        10_000,
        Math.max(1, Number(request.query.pageSize ?? 5_000) || 5_000)
      );
      const [items, total] = await Promise.all([
        context.prisma.application.findMany({
          select: { id: true },
          orderBy: { id: "asc" },
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.application.count()
      ]);
      response.json({
        items: items.map((item) => item.id),
        total,
        page,
        pageSize
      });
    })
  );
  app.get(
    "/internal/applications",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const shiftId =
        typeof request.query.shiftId === "string" ? request.query.shiftId : undefined;
      const feeStatus =
        typeof request.query.feeStatus === "string"
          ? request.query.feeStatus.split(",").filter(Boolean)
          : undefined;
      const ids =
        typeof request.query.ids === "string"
          ? request.query.ids.split(",").filter(Boolean)
          : undefined;
      const page = Math.max(1, Number(request.query.page ?? 1) || 1);
      const pageSize = Math.min(
        10_000,
        Math.max(1, Number(request.query.pageSize ?? 5_000) || 5_000)
      );
      const where = {
        ...(shiftId ? { shiftId } : {}),
        ...(ids && ids.length > 0 ? { id: { in: ids } } : {}),
        ...(feeStatus && feeStatus.length > 0
          ? { feeStatus: { in: feeStatus } }
          : {})
      };
      const [items, total] = await Promise.all([
        context.prisma.application.findMany({
          where,
          orderBy: { submittedAt: "asc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
          select: {
            id: true,
            applicantId: true,
            name: true,
            dateOfBirth: true,
            phone: true,
            email: true,
            category: true,
            districtPreferences: true,
            accessibility: true,
            shiftId: true,
            photoVersion: true,
            feeStatus: true,
            submittedAt: true
          }
        }),
        context.prisma.application.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.get(
    "/internal/applications/:id",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const application = await context.prisma.application.findUnique({
        where: { id: String(request.params.id) },
        select: {
          id: true,
          applicantId: true,
          name: true,
          dateOfBirth: true,
          phone: true,
          email: true,
          category: true,
          districtPreferences: true,
          accessibility: true,
          shiftId: true,
          photoVersion: true,
          feeStatus: true,
          submittedAt: true
        }
      });
      if (!application) {
        throw new HttpError(404, "application_not_found", "Application not found");
      }
      response.json(application);
    })
  );
  app.get(
    "/internal/payments/:id",
    internalOnly(env.INTERNAL_TOKEN),
    asyncHandler(async (request, response) => {
      const payment = await context.prisma.feePayment.findUnique({
        where: { id: String(request.params.id) }
      });
      if (!payment) {
        throw new HttpError(404, "payment_not_found", "Payment not found");
      }
      response.json(payment);
    })
  );

  app.use(authMiddleware(env.AUTH_SECRET));

  app.get(
    "/applications/me",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const application = await context.prisma.application.findFirst({
        where: {
          OR: [{ id: actor.sub }, { applicantId: actor.sub }]
        },
        include: {
          payments: true,
          waiver: true,
          allocation: true,
          admitCards: { orderBy: { version: "desc" }, take: 3 },
          objections: { orderBy: { filedAt: "desc" } }
        }
      });
      if (!application) {
        throw new HttpError(404, "application_not_found", "No application for this user");
      }
      response.json(application);
    })
  );

  app.post(
    "/applications",
    requireRoles("candidate", "admin"),
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const body = ApplicationSchema.parse(request.body);
      if (actor.role === "candidate") {
        const existing = await context.prisma.application.findFirst({
          where: { OR: [{ id: actor.sub }, { applicantId: actor.sub }] }
        });
        if (existing) {
          throw new HttpError(409, "application_exists", "An application already exists");
        }
      }
      const now = await context.clock.now();
      const id = actor.role === "candidate" ? actor.sub : `app_${randomUUID().slice(0, 8)}`;
      const applicantId = actor.role === "candidate" ? actor.sub : id;
      const application = await context.prisma.$transaction(async (tx) => {
        const created = await tx.application.create({
          data: {
            id,
            applicantId,
            name: body.name,
            dateOfBirth: new Date(body.dateOfBirth),
            phone: body.phone,
            email: body.email,
            category: body.category,
            districtPreferences: body.districtPreferences,
            accessibility: body.accessibility,
            status: "submitted",
            feeStatus: "pending",
            submittedAt: new Date(now)
          }
        });
        await appendEvent(tx, {
          type: "application.submitted",
          producer: "applications",
          correlationId: `application_${id}`,
          occurredAt: now,
          payload: {
            applicationId: id,
            applicantId,
            submittedAt: now,
            districtPreferences: body.districtPreferences,
            accessibility: body.accessibility
          }
        });
        return created;
      });
      response.status(201).json(application);
    })
  );

  app.get(
    "/applications",
    requireRoles("finance", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const { page, pageSize } = parsePagination(request);
      const feeStatus =
        typeof request.query.feeStatus === "string" ? request.query.feeStatus : undefined;
      const where = feeStatus ? { feeStatus } : {};
      const [items, total] = await Promise.all([
        context.prisma.application.findMany({
          where,
          orderBy: { submittedAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
          include: { allocation: true, waiver: true }
        }),
        context.prisma.application.count({ where })
      ]);
      response.json({ items, total, page, pageSize });
    })
  );

  app.get(
    "/applications/:id",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const application = await context.prisma.application.findUnique({
        where: { id: String(request.params.id) },
        include: {
          payments: true,
          refunds: true,
          waiver: true,
          allocation: true,
          admitCards: { orderBy: { version: "desc" }, take: 5 },
          objections: { orderBy: { filedAt: "desc" } }
        }
      });
      if (!application) {
        throw new HttpError(404, "application_not_found", "Application not found");
      }
      if (!canViewApplication(actor, application)) {
        throw new HttpError(403, "forbidden", "Not allowed to view this application");
      }
      response.json(application);
    })
  );

  app.post(
    "/applications/:id/photo",
    requireRoles("candidate", "admin"),
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const application = await context.prisma.application.findUnique({
        where: { id: String(request.params.id) }
      });
      if (!application) {
        throw new HttpError(404, "application_not_found", "Application not found");
      }
      if (actor.role === "candidate" && !canViewApplication(actor, application)) {
        throw new HttpError(403, "forbidden", "Not allowed to update this application");
      }
      const now = await context.clock.now();
      const updated = await context.prisma.$transaction(async (tx) => {
        const next = await tx.application.update({
          where: { id: application.id },
          data: { photoVersion: { increment: 1 } }
        });
        await appendEvent(tx, {
          type: "application.photo.updated",
          producer: "applications",
          correlationId: `photo_${application.id}_${next.photoVersion}`,
          occurredAt: now,
          payload: {
            applicationId: application.id,
            photoVersion: next.photoVersion
          }
        });
        return next;
      });
      let regeneration: unknown = { status: "queued" };
      try {
        regeneration = await internalJson(
          env.EXAM_URL,
          "/internal/admitcards/regenerate",
          {
            body: { applicationId: application.id, reason: "photo_update" },
            correlationId: `photo_${application.id}_${updated.photoVersion}`
          }
        );
      } catch (error) {
        console.warn(
          "[applications] exam service did not accept the photo regeneration immediately",
          error instanceof Error ? error.message : error
        );
      }
      response.json({ photoVersion: updated.photoVersion, regeneration });
    })
  );

  app.post(
    "/applications/:id/pay",
    requireRoles("candidate", "admin"),
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const application = await context.prisma.application.findUnique({
        where: { id: String(request.params.id) }
      });
      if (!application) {
        throw new HttpError(404, "application_not_found", "Application not found");
      }
      if (actor.role === "candidate" && !canViewApplication(actor, application)) {
        throw new HttpError(403, "forbidden", "Not allowed to pay for this application");
      }
      if (application.feeStatus === "paid" || application.feeStatus === "waived") {
        return response.json({ status: application.feeStatus });
      }
      const payment = await internalJson<{
        paymentId: string;
        status: string;
      }>(env.SIMULATOR_URL, "/payments/simulate", {
        body: {
          applicationId: application.id,
          amountPaise: EXAM_FEE_PAISE,
          purpose: "exam",
          mode: "success"
        },
        correlationId: `pay_${application.id}`
      });
      response.status(202).json(payment);
    })
  );

  app.post(
    "/applications/:id/objection-payment",
    requireRoles("candidate", "admin"),
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const application = await context.prisma.application.findUnique({
        where: { id: String(request.params.id) }
      });
      if (!application) {
        throw new HttpError(404, "application_not_found", "Application not found");
      }
      if (actor.role === "candidate" && !canViewApplication(actor, application)) {
        throw new HttpError(403, "forbidden", "Not allowed to pay for this application");
      }
      const payment = await internalJson<{ paymentId: string; status: string }>(
        env.SIMULATOR_URL,
        "/payments/simulate",
        {
          body: {
            applicationId: application.id,
            amountPaise: OBJECTION_FEE_PAISE,
            purpose: "objection",
            mode: "success"
          },
          correlationId: `objection_pay_${application.id}`
        }
      );
      response.status(202).json(payment);
    })
  );

  app.post(
    "/applications/:id/waive",
    requireRoles("finance", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const now = await context.clock.now();
      const reason =
        typeof request.body?.reason === "string" ? request.body.reason : "Officer waiver";
      const application = await context.prisma.$transaction(async (tx) => {
        const existing = await tx.application.findUnique({
          where: { id: String(request.params.id) }
        });
        if (!existing) {
          throw new HttpError(404, "application_not_found", "Application not found");
        }
        await tx.feeWaiver.upsert({
          where: { applicationId: existing.id },
          update: { reason },
          create: { applicationId: existing.id, reason }
        });
        const updated = await tx.application.update({
          where: { id: existing.id },
          data: { feeStatus: "waived", status: "fee_waived" }
        });
        await appendEvent(tx, {
          type: "application.fee.waived",
          producer: "applications",
          correlationId: `waive_${existing.id}`,
          occurredAt: now,
          payload: { applicationId: existing.id, reason }
        });
        return updated;
      });
      response.json(application);
    })
  );

  app.get(
    "/fees/summary",
    requireRoles("finance", "controller", "admin"),
    asyncHandler(async (_request, response) => {
      const [payments, refunds, waivers, applications] = await Promise.all([
        context.prisma.feePayment.findMany(),
        context.prisma.feeRefund.findMany(),
        context.prisma.feeWaiver.count(),
        context.prisma.application.count()
      ]);
      const succeeded = payments.filter((payment) => payment.status === "succeeded");
      const examCollected = succeeded
        .filter((payment) => payment.purpose === "exam")
        .reduce((total, payment) => total + payment.amountPaise, 0);
      const objectionCollected = succeeded
        .filter((payment) => payment.purpose === "objection")
        .reduce((total, payment) => total + payment.amountPaise, 0);
      const refunded = refunds.reduce((total, refund) => total + refund.amountPaise, 0);
      response.json({
        applications,
        waivers,
        payments: payments.length,
        succeeded: succeeded.length,
        failed: payments.filter((payment) => payment.status === "failed").length,
        examCollectedPaise: examCollected,
        objectionCollectedPaise: objectionCollected,
        refundedPaise: refunded,
        netPaise: examCollected + objectionCollected - refunded
      });
    })
  );

  app.get(
    "/fees/payments",
    requireRoles("finance", "controller", "admin"),
    asyncHandler(async (request, response) => {
      const { page, pageSize } = parsePagination(request);
      const [items, total] = await Promise.all([
        context.prisma.feePayment.findMany({
          orderBy: { receivedAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.feePayment.count()
      ]);
      response.json({ items, total, page, pageSize });
    })
  );

  app.use(errorHandler());
  return app;
}

export { iso };
