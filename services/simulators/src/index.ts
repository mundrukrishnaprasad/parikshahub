import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import { z } from "zod";
import { verifyDepartmentSignature } from "@parikshahub/domain";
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
  payment: "ok"
};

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
  channel: z.enum(["sms", "whatsapp", "email", "department", "payment"]),
  mode: z.enum(["ok", "drop", "fail", "timeout"])
});

const context = await createPlatformContext();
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
    if (faults.department === "fail") {
      throw new HttpError(500, "department_unavailable", "Simulated department outage");
    }
    let payload: unknown = raw;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = raw;
    }
    const record = payload as { postId?: string; revision?: number };
    const accepted = faults.department !== "drop";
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
  response.json({ faults });
});
app.post(
  "/faults",
  asyncHandler(async (request, response) => {
    const body = FaultSchema.parse(request.body);
    faults[body.channel] = body.mode;
    response.json({ faults });
  })
);
app.post("/reset", (_request, response) => {
  for (const key of Object.keys(faults)) {
    faults[key] = "ok";
  }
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
  const mode = faults[channel] ?? "ok";
  if (mode === "timeout") {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    throw new HttpError(504, "vendor_timeout", "Simulated vendor timeout");
  }
  if (mode === "fail") {
    throw new HttpError(500, "vendor_error", "Simulated vendor failure");
  }
  const cost = channel === "sms" ? 20 : channel === "whatsapp" ? 35 : 5;
  const message: VendorMessage = {
    id: `msg_${randomUUID()}`,
    channel,
    to: body.to,
    template: body.template,
    dedupeKey: body.dedupeKey,
    status: mode === "drop" ? "dropped" : "sent",
    costPaise: mode === "drop" ? 0 : cost,
    createdAt: new Date().toISOString()
  };
  messages.set(message.id, message);
  messagesByDedupe.set(message.dedupeKey, message);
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

    if (faults.payment === "timeout" || body.mode === "timeout") {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      throw new HttpError(504, "gateway_timeout", "Simulated payment gateway timeout");
    }
    if (faults.payment === "fail" || body.mode === "fail") {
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
