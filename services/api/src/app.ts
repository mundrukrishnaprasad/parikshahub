import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import type { PrismaClient } from "@parikshahub/db";
import type { Role } from "@parikshahub/domain";
import {
  asyncHandler,
  authMiddleware,
  correlationIdOf,
  correlationMiddleware,
  env,
  errorHandler,
  HttpError,
  internalJson,
  parsePagination,
  requireRoles,
  signToken,
  verifyPassword,
  type AuthenticatedRequest,
  type ObjectStore
} from "@parikshahub/platform";
import type { TokenPayload } from "@parikshahub/platform";
import type { EventBus } from "@parikshahub/bus";
import { readResultCache, resultCacheHealth, writeResultCache } from "./resultCache.js";

const LoginSchema = z.object({
  email: z.string().min(3),
  password: z.string().min(1)
});

const ClockSchema = z.object({
  time: z.string().min(1)
});

const AdvanceSchema = z.object({
  milliseconds: z.number().int()
});

export interface GatewayContext {
  prisma: PrismaClient;
  bus: EventBus;
  clock: { now(): Promise<string>; set(iso: string): Promise<string>; advance(ms: number): Promise<string>; reset(): Promise<string> };
  store: ObjectStore;
}

function actorOf(request: express.Request): TokenPayload {
  return (request as AuthenticatedRequest).actor!;
}

function proxyTo(baseUrl: string): express.RequestHandler {
  return asyncHandler(async (request, response) => {
    const target = `${baseUrl}${request.originalUrl}`;
    const headers: Record<string, string> = {
      "x-correlation-id": correlationIdOf(request)
    };
    const authorization = request.header("authorization");
    if (authorization) {
      headers.authorization = authorization;
    }
    const contentType = request.header("content-type");
    if (contentType) {
      headers["content-type"] = contentType;
    }
    const hasBody =
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      request.body !== undefined &&
      request.body !== null;
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
      signal: AbortSignal.timeout(60_000)
    });
    response.status(upstream.status);
    upstream.headers.forEach((value, key) => {
      if (
        key !== "content-encoding" &&
        key !== "transfer-encoding" &&
        key !== "connection" &&
        key !== "content-length"
      ) {
        response.setHeader(key, value);
      }
    });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    response.send(buffer);
  });
}

export function createGatewayApp(context: GatewayContext): express.Express {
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
      service: "gateway",
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime())
    });
  });
  app.get(
    "/ready",
    asyncHandler(async (_request, response) => {
      const [database, bus, cache] = await Promise.all([
        context.prisma
          .$queryRaw`SELECT 1`
          .then(() => "up")
          .catch(() => "down"),
        context.bus
          .health()
          .then((health) => (health.ok ? "up" : "down"))
          .catch(() => "down"),
        resultCacheHealth()
      ]);
      // Redis accelerates public result reads but is never required for
      // readiness: the gateway falls back to PostgreSQL when it is down.
      const ready = database === "up" && bus === "up";
      response.status(ready ? 200 : 503).json({
        status: ready ? "ready" : "not_ready",
        database,
        bus,
        cache
      });
    })
  );

  app.get("/demo/users", (_request, response) => {
    response.json({
      password: env.DEMO_PASSWORD,
      users: [
        { email: "candidate@parikshahub.local", role: "candidate", name: "Demo Candidate" },
        { email: "finance@parikshahub.local", role: "finance", name: "Finance Officer" },
        { email: "controller@parikshahub.local", role: "controller", name: "Controller of Examinations" },
        { email: "scanner@parikshahub.local", role: "scanner", name: "Scanning Agency" },
        { email: "expert@parikshahub.local", role: "expert", name: "Subject Expert" },
        { email: "department@parikshahub.local", role: "department", name: "Revenue Department User" },
        { email: "admin@parikshahub.local", role: "admin", name: "Platform Admin" }
      ]
    });
  });

  app.post(
    "/auth/login",
    asyncHandler(async (request, response) => {
      const body = LoginSchema.parse(request.body);
      const user = await context.prisma.user.findUnique({
        where: { email: body.email.toLowerCase() }
      });
      if (!user || !verifyPassword(body.password, user.passwordHash)) {
        throw new HttpError(401, "invalid_credentials", "Email or password is incorrect");
      }
      const token = signToken(
        {
          sub: user.id,
          role: user.role as Role,
          ...(user.departmentId ? { departmentId: user.departmentId } : {}),
          ...(user.centreId ? { centreId: user.centreId } : {})
        },
        env.AUTH_SECRET
      );
      response.json({
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          departmentId: user.departmentId,
          centreId: user.centreId
        }
      });
    })
  );

  app.get(
    "/public/verify",
    asyncHandler(async (request, response) => {
      const token = typeof request.query.token === "string" ? request.query.token : "";
      if (!token) {
        throw new HttpError(400, "token_required", "token query parameter is required");
      }
      const upstream = await fetch(
        `${env.EXAM_URL}/admitcards/verify?token=${encodeURIComponent(token)}`,
        {
          method: "GET",
          headers: {
            "x-internal-token": env.INTERNAL_TOKEN,
            "x-correlation-id": correlationIdOf(request)
          },
          signal: AbortSignal.timeout(15_000)
        }
      );
      const text = await upstream.text();
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (upstream.status === 404 || upstream.ok) {
        response.status(upstream.status).json(body);
        return;
      }
      throw new Error(`GET ${env.EXAM_URL}/admitcards/verify failed (${upstream.status}): ${text}`);
    })
  );

  app.get(
    "/public/results/:applicationId",
    asyncHandler(async (request, response) => {
      const applicationId = String(request.params.applicationId);
      const revision = await context.prisma.resultRevision.findFirst({
        orderBy: { revision: "desc" }
      });
      if (!revision) {
        throw new HttpError(404, "result_not_published", "No result has been published");
      }
      const now = await context.clock.now();
      if (revision.announcedAt.getTime() > new Date(now).getTime()) {
        throw new HttpError(425, "result_not_announced", "Results are not visible yet", {
          announcedAt: revision.announcedAt.toISOString()
        });
      }
      const dob = typeof request.query.dob === "string" ? request.query.dob : undefined;
      if (!dob) {
        throw new HttpError(
          400,
          "dob_required",
          "Date of birth is required to look up a result"
        );
      }
      const cacheKey = `result:v${revision.revision}:${applicationId}:${dob}`;
      const cached = await readResultCache(cacheKey);
      if (cached) {
        response.json(cached);
        return;
      }
      const row = await context.prisma.resultRow.findUnique({
        where: {
          revision_applicationId: {
            revision: revision.revision,
            applicationId
          }
        },
        include: { application: { select: { name: true, dateOfBirth: true } } }
      });
      if (!row) {
        throw new HttpError(404, "result_not_found", "No result for this application");
      }
      if (row.application.dateOfBirth.toISOString().slice(0, 10) !== dob) {
        throw new HttpError(404, "result_not_found", "No result for this application");
      }
      const body = {
        revision: revision.revision,
        announcedAt: revision.announcedAt.toISOString(),
        applicationId: row.applicationId,
        candidateName: row.application.name,
        rank: row.rank,
        normalisedMarks: row.normalisedMarks,
        rawMarks: row.rawMarks,
        wrong: row.wrong,
        shiftId: row.shiftId
      };
      await writeResultCache(cacheKey, body, 60);
      response.json(body);
    })
  );

  app.post(
    "/payments/callback",
    proxyTo(env.APPLICATIONS_URL)
  );
  app.post(
    "/fees/callback",
    proxyTo(env.APPLICATIONS_URL)
  );

  app.use(authMiddleware(env.AUTH_SECRET));

  app.get(
    "/auth/me",
    asyncHandler(async (request, response) => {
      const actor = actorOf(request);
      const user = await context.prisma.user.findUnique({ where: { id: actor.sub } });
      if (!user) {
        throw new HttpError(404, "user_not_found", "User not found");
      }
      response.json({
        actor,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          departmentId: user.departmentId,
          centreId: user.centreId
        }
      });
    })
  );

  app.get(
    "/admin/clock",
    requireRoles("admin", "controller"),
    asyncHandler(async (_request, response) => {
      response.json({ currentTime: await context.clock.now() });
    })
  );
  app.post(
    "/admin/clock",
    requireRoles("admin"),
    asyncHandler(async (request, response) => {
      const body = ClockSchema.parse(request.body);
      const currentTime = await context.clock.set(body.time);
      await context.prisma.auditLog.create({
        data: {
          id: `audit_${randomUUID()}`,
          entity: "system_clock",
          entityId: "singleton",
          action: "clock.set",
          payload: { time: body.time },
          correlationId: correlationIdOf(request),
          actorId: actorOf(request).sub
        }
      });
      response.json({ currentTime });
    })
  );
  app.post(
    "/admin/clock/advance",
    requireRoles("admin"),
    asyncHandler(async (request, response) => {
      const body = AdvanceSchema.parse(request.body);
      const currentTime = await context.clock.advance(body.milliseconds);
      response.json({ currentTime });
    })
  );
  app.post(
    "/admin/clock/reset",
    requireRoles("admin"),
    asyncHandler(async (_request, response) => {
      response.json({ currentTime: await context.clock.reset() });
    })
  );

  app.get(
    "/admin/settings",
    requireRoles("admin", "controller"),
    asyncHandler(async (_request, response) => {
      const settings = await context.prisma.setting.findMany({ orderBy: { key: "asc" } });
      response.json({ items: settings });
    })
  );
  app.put(
    "/admin/settings/:key",
    requireRoles("admin", "controller"),
    asyncHandler(async (request, response) => {
      const body = z.object({ value: z.unknown() }).parse(request.body);
      const setting = await context.prisma.setting.upsert({
        where: { key: String(request.params.key) },
        update: { value: body.value as never },
        create: { key: String(request.params.key), value: body.value as never }
      });
      response.json(setting);
    })
  );

  app.get(
    "/admin/audit",
    requireRoles("admin", "controller"),
    asyncHandler(async (request, response) => {
      const { page, pageSize } = parsePagination(request);
      const [items, total] = await Promise.all([
        context.prisma.auditLog.findMany({
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize
        }),
        context.prisma.auditLog.count()
      ]);
      response.json({ items, total, page, pageSize });
    })
  );
  app.get(
    "/admin/stats",
    requireRoles("admin", "controller", "finance"),
    asyncHandler(async (_request, response) => {
      const [
        applications,
        allocations,
        admitCards,
        sheets,
        scores,
        resultRevisions,
        notifications,
        departmentNotifications,
        objections
      ] = await Promise.all([
        context.prisma.application.count(),
        context.prisma.allocation.count(),
        context.prisma.admitCard.count(),
        context.prisma.sheet.count(),
        context.prisma.score.count(),
        context.prisma.resultRevision.count(),
        context.prisma.notification.count(),
        context.prisma.departmentNotification.count(),
        context.prisma.objection.count()
      ]);
      response.json({
        applications,
        allocations,
        admitCards,
        sheets,
        scores,
        resultRevisions,
        notifications,
        departmentNotifications,
        objections,
        currentTime: await context.clock.now()
      });
    })
  );
  app.get(
    "/admin/revisions",
    requireRoles("admin", "controller", "finance"),
    asyncHandler(async (_request, response) => {
      const revisions = await context.prisma.resultRevision.findMany({
        orderBy: { revision: "desc" },
        include: { _count: { select: { rows: true } } }
      });
      response.json({
        items: revisions.map((revision) => ({
          revision: revision.revision,
          reason: revision.reason,
          publishedAt: revision.publishedAt,
          announcedAt: revision.announcedAt,
          candidateCount: revision.candidateCount,
          rows: revision._count.rows
        }))
      });
    })
  );
  app.get(
    "/admin/events",
    requireRoles("admin", "controller"),
    asyncHandler(async (request, response) => {
      const type = typeof request.query.type === "string" ? request.query.type : undefined;
      const limit = Math.min(500, Math.max(1, Number(request.query.limit ?? 100) || 100));
      const items = await context.prisma.outboxEvent.findMany({
        where: type ? { type } : {},
        orderBy: { occurredAt: "desc" },
        take: limit
      });
      response.json({ items, total: items.length });
    })
  );
  app.get(
    "/admin/outbox",
    requireRoles("admin", "controller"),
    asyncHandler(async (_request, response) => {
      const grouped = await context.prisma.outboxEvent.groupBy({
        by: ["status"],
        _count: { _all: true }
      });
      response.json({
        byStatus: Object.fromEntries(
          grouped.map((row) => [row.status, row._count._all])
        )
      });
    })
  );

  const routes: Array<{ prefix: string; baseUrl: string }> = [
    { prefix: "/applications", baseUrl: env.APPLICATIONS_URL },
    { prefix: "/fees", baseUrl: env.APPLICATIONS_URL },
    { prefix: "/payments", baseUrl: env.APPLICATIONS_URL },
    { prefix: "/allocations", baseUrl: env.EXAM_URL },
    { prefix: "/centres", baseUrl: env.EXAM_URL },
    { prefix: "/admitcards", baseUrl: env.EXAM_URL },
    { prefix: "/attendance", baseUrl: env.EXAM_URL },
    { prefix: "/shifts", baseUrl: env.EXAM_URL },
    { prefix: "/keys", baseUrl: env.SCORING_URL },
    { prefix: "/uploads", baseUrl: env.SCORING_URL },
    { prefix: "/sheets", baseUrl: env.SCORING_URL },
    { prefix: "/scoring", baseUrl: env.SCORING_URL },
    { prefix: "/scores", baseUrl: env.SCORING_URL },
    { prefix: "/results", baseUrl: env.SCORING_URL },
    { prefix: "/objections", baseUrl: env.SCORING_URL },
    { prefix: "/notifications", baseUrl: env.NOTIFICATIONS_URL },
    { prefix: "/campaigns", baseUrl: env.NOTIFICATIONS_URL },
    { prefix: "/departments", baseUrl: env.NOTIFICATIONS_URL },
    { prefix: "/department-notifications", baseUrl: env.NOTIFICATIONS_URL }
  ];
  for (const route of routes) {
    app.use(route.prefix, proxyTo(route.baseUrl));
  }

  app.use(errorHandler());
  return app;
}
