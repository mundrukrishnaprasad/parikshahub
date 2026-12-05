import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import { sheetChecksum, verifyDepartmentSignature } from "@parikshahub/domain";
import {
  asyncHandler,
  createPlatformContext,
  env,
  errorHandler,
  HttpError,
  internalJson,
  startService
} from "@parikshahub/platform";

type FaultMode = "ok" | "drop" | "fail" | "timeout";

interface VendorMessage {
  id: string;
  channel: string;
  to: string;
  template: string;
  dedupeKey: string;
  status: "sent" | "dropped" | "failed";
  costPaise: number;
  createdAt: string;
}

interface PaymentTransaction {
  id: string;
  gatewayPaymentId: string;
  applicationId: string;
  amountPaise: number;
  purpose: string;
  mode: string;
  outcome?: string;
  callbackStatus?: string;
  createdAt: string;
}

interface DepartmentDelivery {
  id: string;
  departmentId: string;
  postId?: string;
  revision?: number;
  signatureValid: boolean;
  accepted: boolean;
  payload: unknown;
  receivedAt: string;
}

const faults: Record<string, FaultMode> = {
  sms: "ok",
  whatsapp: "ok",
  email: "ok",
  department: "ok",
  payment: "ok",
  scanning: "ok"
};
const faultUntil: Record<string, string | undefined> = {};
const smsSendTimes: number[] = [];

const SMS_RATE_PER_SECOND = 100;
const SMS_DROP_PERCENT = 2;

const messages = new Map<string, VendorMessage>();
const messagesByDedupe = new Map<string, VendorMessage>();
const payments: PaymentTransaction[] = [];
const deliveries: DepartmentDelivery[] = [];

const VendorSchema = z.object({
  applicationId: z.string().min(1),
  to: z.string().min(1),
  template: z.string().min(1),
  revision: z.number().int().optional(),
  dedupeKey: z.string().min(1),
  attempt: z.number().int().optional()
});

const PaymentSchema = z.object({
  applicationId: z.string().min(1),
  amountPaise: z.number().int().positive(),
  purpose: z.enum(["exam", "objection"]).default("exam"),
  mode: z.enum(["success", "fail", "timeout", "duplicate"]).default("success")
});

const FaultSchema = z.object({
  channel: z.enum(["sms", "whatsapp", "email", "department", "payment", "scanning"]),
  mode: z.enum(["ok", "drop", "fail", "timeout"]),
  durationMs: z.number().int().positive().optional(),
  until: z.string().min(1).optional()
});

const ScanGenerateSchema = z.object({
  hubId: z.string().min(1).default("hub-1"),
  batchId: z.string().min(1).optional(),
  shiftId: z.string().min(1).default("shift-1"),
  count: z.number().int().positive().max(500).default(10),
  startIndex: z.number().int().nonnegative().default(0),
  corruptEvery: z.number().int().positive().optional(),
  duplicateEvery: z.number().int().positive().optional()
});

const context = await createPlatformContext();

async function activeFault(channel: string): Promise<FaultMode> {
  const until = faultUntil[channel];
  if (until) {
    const now = await context.clock.now();
    if (now >= until) {
      faults[channel] = "ok";
      delete faultUntil[channel];
      return "ok";
    }
  }
  return faults[channel] ?? "ok";
}

async function waitForSmsSlot(): Promise<void> {
  // A real SMS vendor accepts a sustained 100 messages/second. Requests that
  // arrive faster wait for the next one-second window rather than failing.
  while (true) {
    const now = Date.now();
    while (smsSendTimes.length > 0 && smsSendTimes[0]! <= now - 1_000) {
      smsSendTimes.shift();
    }
    if (smsSendTimes.length < SMS_RATE_PER_SECOND) {
      smsSendTimes.push(now);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function deterministicDrop(key: string, percent: number): boolean {
  // Deterministic so a scenario can reproduce the same 2% drop without a seed.
  let hash = 2_166_136_261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % 1_000 < percent * 10;
}

async function sendVendorReceipt(input: {
  vendorMessageId: string;
  status: "delivered" | "failed";
  reason?: string;
}): Promise<void> {
  // A receipt can arrive before the notification service has persisted the
  // vendor message id (for example after a gateway timeout and queue retry),
  // so retry briefly until the receipt can be matched.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const result = await internalJson<{ matched?: boolean }>(
        env.NOTIFICATIONS_URL,
        "/internal/receipts",
        {
          body: {
            vendorMessageId: input.vendorMessageId,
            status: input.status,
            occurredAt: new Date().toISOString(),
            ...(input.reason ? { reason: input.reason } : {})
          },
          correlationId: input.vendorMessageId,
          timeoutMs: 5_000
        }
      );
      if (result.matched) {
        return;
      }
    } catch {
      // The notification service may still be starting; retry below.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

interface KeyQuestion {
  questionId: number;
  accepted: string[];
  dropped?: boolean;
}

function generatedAnswers(
  questions: readonly KeyQuestion[],
  seed: number
): Record<string, string | null> {
  const answers: Record<string, string | null> = {};
  for (const question of questions) {
    const roll = (question.questionId * 37 + seed * 17) % 100;
    if (roll < 10) {
      answers[String(question.questionId)] = null;
    } else if (roll < 30) {
      answers[String(question.questionId)] =
        ["A", "B", "C", "D"].find(
          (option) => !question.accepted.includes(option)
        ) ?? "D";
    } else {
      answers[String(question.questionId)] = question.accepted[0] ?? "A";
    }
  }
  return answers;
}

const app = express();
app.disable("x-powered-by");
app.use(cors({ origin: true }));

// Department receivers need the exact signed body, so this route is registered
// before the JSON parser and reads the raw text itself.
app.post(
  "/departments/:departmentId",
  express.text({ type: "*/*", limit: "2mb" }),
  asyncHandler(async (request, response) => {
    const departmentId = String(request.params.departmentId);
    const raw = typeof request.body === "string" ? request.body : String(request.body ?? "");
    const signature = request.header("x-pariksha-signature") ?? "";
    const department = await context.prisma.department.findUnique({
      where: { id: departmentId }
    });
    if (!department) {
      throw new HttpError(404, "department_not_found", "Unknown department");
    }
    const signatureValid = verifyDepartmentSignature(
      department.signingSecret,
      raw,
      signature
    );
    if (!signatureValid) {
      throw new HttpError(400, "invalid_signature", "Department signature is invalid");
    }
    const mode = await activeFault("department");
    if (mode === "timeout") {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      throw new HttpError(504, "department_timeout", "Simulated department timeout");
    }
    if (mode === "fail") {
      throw new HttpError(500, "department_unavailable", "Simulated department outage");
    }
    let payload: unknown = raw;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = raw;
    }
    const record = payload as { postId?: string; revision?: number };
    const accepted = mode !== "drop";
    const delivery: DepartmentDelivery = {
      id: `delivery_${randomUUID()}`,
      departmentId,
      ...(record.postId ? { postId: record.postId } : {}),
      ...(record.revision ? { revision: record.revision } : {}),
      signatureValid,
      accepted,
      payload,
      receivedAt: new Date().toISOString()
    };
    deliveries.push(delivery);
    response.status(accepted ? 200 : 202).json({
      accepted,
      deliveryId: delivery.id,
      signatureValid
    });
  })
);

app.use(express.json({ limit: "8mb" }));

app.get("/health", (_request, response) => {
  response.json({
    status: "ok",
    service: "simulators",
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

app.get("/faults", (_request, response) => {
  response.json({ faults, until: faultUntil });
});
app.post(
  "/faults",
  asyncHandler(async (request, response) => {
    const body = FaultSchema.parse(request.body);
    const now = await context.clock.now();
    faults[body.channel] = body.mode;
    if (body.mode === "ok") {
      delete faultUntil[body.channel];
    } else {
      const explicitUntil = body.until
        ? new Date(body.until).toISOString()
        : body.durationMs
          ? new Date(new Date(now).getTime() + body.durationMs).toISOString()
          : body.channel === "department"
            ? new Date(new Date(now).getTime() + 24 * 60 * 60_000).toISOString()
            : undefined;
      if (explicitUntil) {
        faultUntil[body.channel] = explicitUntil;
      } else {
        delete faultUntil[body.channel];
      }
    }
    response.json({ faults, until: faultUntil });
  })
);
app.post("/reset", (_request, response) => {
  for (const key of Object.keys(faults)) {
    faults[key] = "ok";
    delete faultUntil[key];
  }
  smsSendTimes.length = 0;
  messages.clear();
  messagesByDedupe.clear();
  payments.length = 0;
  deliveries.length = 0;
  response.json({ status: "reset" });
});

app.get("/vendors/messages", (_request, response) => {
  response.json({ items: [...messages.values()], total: messages.size });
});

const vendorHandler = asyncHandler(async (request, response) => {
  const channel = String(request.params.channel);
  const body = VendorSchema.parse(request.body);
  const existing = messagesByDedupe.get(body.dedupeKey);
  if (existing) {
    response.json({
      messageId: existing.id,
      dropped: existing.status === "dropped",
      costPaise: 0,
      duplicate: true
    });
    return;
  }
  const mode = await activeFault(channel);
  if (channel === "sms") {
    await waitForSmsSlot();
  }
  if (mode === "fail") {
    throw new HttpError(500, "vendor_error", "Simulated vendor failure");
  }
  const dropped =
    mode === "drop" ||
    (channel === "sms" &&
      mode === "ok" &&
      deterministicDrop(body.dedupeKey, SMS_DROP_PERCENT));
  const cost = channel === "sms" ? 20 : channel === "whatsapp" ? 35 : 5;
  const message: VendorMessage = {
    id: `msg_${randomUUID()}`,
    channel,
    to: body.to,
    template: body.template,
    dedupeKey: body.dedupeKey,
    status: dropped ? "dropped" : "sent",
    costPaise: dropped ? 0 : cost,
    createdAt: new Date().toISOString()
  };
  messages.set(message.id, message);
  messagesByDedupe.set(message.dedupeKey, message);

  if (channel === "whatsapp" && !dropped) {
    // WhatsApp receipts are asynchronous and can arrive minutes later. The
    // notification service reconciles them by vendor message id.
    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await sendVendorReceipt({
        vendorMessageId: message.id,
        status: "delivered"
      });
    })().catch((error) => {
      console.error(
        "[simulators] WhatsApp receipt failed",
        error instanceof Error ? error.message : error
      );
    });
  }

  if (mode === "timeout") {
    // The message has been accepted by the vendor even though the caller sees
    // a timeout. A late receipt and the caller's retry will both reconcile it.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    throw new HttpError(504, "vendor_timeout", "Simulated vendor timeout");
  }

  response.json({
    messageId: message.id,
    dropped: message.status === "dropped",
    costPaise: message.costPaise
  });
});
app.post("/vendors/:channel/send", vendorHandler);

async function sendPaymentCallback(input: {
  gatewayPaymentId: string;
  applicationId: string;
  amountPaise: number;
  purpose: "exam" | "objection";
  status: "succeeded" | "failed";
}): Promise<{ outcome?: string; paymentId?: string; status: number; body: unknown }> {
  const response = await fetch(`${env.APPLICATIONS_URL}/fees/callback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      gatewayPaymentId: input.gatewayPaymentId,
      applicationId: input.applicationId,
      amountPaise: input.amountPaise,
      status: input.status,
      purpose: input.purpose,
      receivedAt: new Date().toISOString()
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const body = (await response.json().catch(() => ({}))) as {
    outcome?: string;
    paymentId?: string;
  };
  return { ...body, status: response.status, body };
}

app.post(
  "/payments/simulate",
  asyncHandler(async (request, response) => {
    const body = PaymentSchema.parse(request.body);
    const gatewayPaymentId = `gw_${randomUUID()}`;
    const transaction: PaymentTransaction = {
      id: `txn_${randomUUID()}`,
      gatewayPaymentId,
      applicationId: body.applicationId,
      amountPaise: body.amountPaise,
      purpose: body.purpose,
      mode: body.mode,
      createdAt: new Date().toISOString()
    };
    payments.push(transaction);

    const paymentFault = await activeFault("payment");
    if (paymentFault === "timeout" || body.mode === "timeout") {
      // The gateway timed out from the caller's point of view but still
      // completed the charge. A late success callback must be accepted.
      setTimeout(() => {
        void sendPaymentCallback({
          gatewayPaymentId,
          applicationId: body.applicationId,
          amountPaise: body.amountPaise,
          purpose: body.purpose,
          status: "succeeded"
        })
          .then((callback) => {
            transaction.outcome = callback.outcome;
            transaction.callbackStatus = "succeeded";
          })
          .catch((error) => {
            console.error(
              "[simulators] late payment callback failed",
              error instanceof Error ? error.message : error
            );
          });
      }, 4_000);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      throw new HttpError(504, "gateway_timeout", "Simulated payment gateway timeout");
    }
    if (paymentFault === "fail" || body.mode === "fail") {
      const callback = await sendPaymentCallback({
        gatewayPaymentId,
        applicationId: body.applicationId,
        amountPaise: body.amountPaise,
        purpose: body.purpose,
        status: "failed"
      });
      transaction.outcome = callback.outcome;
      transaction.callbackStatus = "failed";
      response.status(402).json({
        gatewayPaymentId,
        status: "failed",
        outcome: callback.outcome,
        paymentId: callback.paymentId
      });
      return;
    }

    const first = await sendPaymentCallback({
      gatewayPaymentId,
      applicationId: body.applicationId,
      amountPaise: body.amountPaise,
      purpose: body.purpose,
      status: "succeeded"
    });
    transaction.outcome = first.outcome;
    transaction.callbackStatus = "succeeded";

    if (body.mode === "duplicate") {
      const second = await sendPaymentCallback({
        gatewayPaymentId,
        applicationId: body.applicationId,
        amountPaise: body.amountPaise,
        purpose: body.purpose,
        status: "succeeded"
      });
      response.status(201).json({
        gatewayPaymentId,
        status: "succeeded",
        outcome: first.outcome,
        paymentId: first.paymentId,
        duplicateOutcome: second.outcome
      });
      return;
    }

    response.status(201).json({
      gatewayPaymentId,
      status: "succeeded",
      outcome: first.outcome,
      paymentId: first.paymentId
    });
  })
);
app.get("/payments/transactions", (_request, response) => {
  response.json({ items: payments, total: payments.length });
});

app.post(
  "/scanning/hub/generate",
  asyncHandler(async (request, response) => {
    const body = ScanGenerateSchema.parse(request.body ?? {});
    const mode = await activeFault("scanning");
    if (mode === "fail") {
      throw new HttpError(500, "scanning_unavailable", "Simulated scanning hub failure");
    }
    if (mode === "timeout") {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      throw new HttpError(504, "scanning_timeout", "Simulated scanning hub timeout");
    }

    const batchId = body.batchId ?? `batch_${randomUUID()}`;
    const allocations = await context.prisma.allocation.findMany({
      where: { shiftId: body.shiftId },
      orderBy: { applicationId: "asc" },
      skip: body.startIndex,
      take: body.count
    });
    if (allocations.length === 0) {
      throw new HttpError(
        404,
        "no_allocations",
        `No allocations exist for shift ${body.shiftId}`
      );
    }
    const key = await context.prisma.answerKey.findFirst({
      where: { shiftId: body.shiftId },
      orderBy: { version: "desc" }
    });
    const questions = Array.isArray(key?.questions)
      ? (key.questions as unknown as KeyQuestion[])
      : [];

    const sheets: Array<Record<string, unknown>> = [];
    let index = 0;
    for (let offset = 0; offset < allocations.length; offset += 1) {
      const allocation = allocations[offset]!;
      const sheetId = `sheet_${batchId}_${offset}`;
      const imageKey = `sheets/${sheetId}.png`;
      const checksum = sheetChecksum(sheetId, imageKey);
      const corrupt =
        body.corruptEvery !== undefined &&
        (offset + 1) % body.corruptEvery === 0;
      const sheet = {
        index: index++,
        sheetId,
        applicationId: allocation.applicationId,
        shiftId: allocation.shiftId,
        imageKey,
        checksum,
        answers: generatedAnswers(questions, body.startIndex + offset),
        ...(corrupt
          ? { corrupt: true, corruptReason: "simulated_corrupt_image" }
          : {})
      };
      sheets.push(sheet);
      if (
        body.duplicateEvery !== undefined &&
        (offset + 1) % body.duplicateEvery === 0
      ) {
        sheets.push({ ...sheet, index: index++ });
      }
    }

    if (mode === "drop") {
      response.status(202).json({
        hubId: body.hubId,
        batchId,
        total: sheets.length,
        forwarded: false,
        sheets: sheets.length
      });
      return;
    }

    const summary = await internalJson<Record<string, unknown>>(
      env.SCORING_URL,
      "/internal/uploads/batch",
      {
        body: {
          hubId: body.hubId,
          batchId,
          total: sheets.length,
          sheets
        },
        correlationId: batchId
      }
    );
    response.status(201).json({
      hubId: body.hubId,
      batchId,
      total: sheets.length,
      forwarded: true,
      summary
    });
  })
);

app.post(
  "/scanning/hub/upload",
  asyncHandler(async (request, response) => {
    const result = await internalJson<Record<string, unknown>>(
      env.SCORING_URL,
      "/internal/uploads/batch",
      { body: request.body }
    );
    response.status(201).json(result);
  })
);

app.get("/departments/received", (_request, response) => {
  response.json({ items: deliveries, total: deliveries.length });
});

app.use(errorHandler());

startService({
  name: "simulators",
  app,
  port: Number(process.env.SIMULATOR_PORT ?? 4200),
  close: () => context.close()
});
