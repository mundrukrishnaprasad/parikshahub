import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@parikshahub/db";
import type { EventBus } from "@parikshahub/bus";
import {
  dedupeKey as makeDedupeKey,
  signDepartmentPayload,
  type Channel
} from "@parikshahub/domain";
import { QUEUES } from "@parikshahub/shared";
import {
  getApplication,
  listApplicationIds
} from "./applicationDirectory.js";
import { listTopResultRows } from "./scoringDirectory.js";
import { env } from "./config.js";
import { appendEvent } from "./outbox.js";
import { isUniqueViolation } from "./prismaErrors.js";

function vendorPath(channel: Channel): string {
  if (channel === "sms") {
    return "/vendors/sms/send";
  }
  if (channel === "whatsapp") {
    return "/vendors/whatsapp/send";
  }
  return "/vendors/email/send";
}

async function enqueueNotification(
  bus: EventBus,
  notificationId: string,
  correlationId: string,
  now: string
): Promise<void> {
  await bus.enqueue(
    QUEUES.notification,
    {
      id: randomUUID(),
      kind: "notification",
      payload: { notificationId },
      correlationId,
      enqueuedAt: now
    },
    { priority: 5 }
  );
}

export interface CampaignResult {
  requested: number;
  created: number;
  duplicates: number;
  channels: string[];
}

export async function createNotificationCampaign(
  prisma: PrismaClient,
  bus: EventBus,
  input: {
    template: string;
    revision: number;
    applicationIds?: string[];
    channels?: Channel[];
    now: string;
    correlationId?: string;
  }
): Promise<CampaignResult> {
  const channels = input.channels ?? ["sms"];
  const recipients = input.applicationIds ?? (await listApplicationIds());
  let created = 0;
  let duplicates = 0;
  for (const channel of channels) {
    for (const applicationId of recipients) {
      const key = makeDedupeKey(applicationId, channel, input.template, input.revision);
      const existing = await prisma.notification.findUnique({
        where: { dedupeKey: key }
      });
      if (existing) {
        duplicates += 1;
        continue;
      }
      const notification = await prisma.notification.create({
        data: {
          id: `ntf_${randomUUID()}`,
          applicationId,
          channel,
          template: input.template,
          revision: input.revision,
          dedupeKey: key,
          status: "pending",
          attempts: 0,
          nextAttemptAt: new Date(input.now)
        }
      });
      created += 1;
      await enqueueNotification(
        bus,
        notification.id,
        input.correlationId ?? `campaign_${input.template}_${input.revision}`,
        input.now
      );
    }
  }
  return {
    requested: recipients.length * channels.length,
    created,
    duplicates,
    channels
  };
}

export async function createSingleNotification(
  prisma: PrismaClient,
  bus: EventBus,
  input: {
    notificationId: string;
    applicationId: string;
    channel: Channel;
    template: string;
    revision: number;
    now: string;
    correlationId?: string;
  }
): Promise<{ status: "created" | "duplicate"; id: string }> {
  const key = makeDedupeKey(
    input.applicationId,
    input.channel,
    input.template,
    input.revision
  );
  const existing = await prisma.notification.findUnique({ where: { dedupeKey: key } });
  if (existing) {
    return { status: "duplicate", id: existing.id };
  }
  let notification;
  try {
    notification = await prisma.notification.create({
      data: {
        id: input.notificationId,
        applicationId: input.applicationId,
        channel: input.channel,
        template: input.template,
        revision: input.revision,
        dedupeKey: key,
        status: "pending",
        attempts: 0,
        nextAttemptAt: new Date(input.now)
      }
    });
  } catch (error) {
    // Duplicate deliveries and concurrent producers both attempt this insert.
    // The dedupe key, not the pre-read, is the source of truth.
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const raced = await prisma.notification.findUnique({ where: { dedupeKey: key } });
    if (!raced) {
      throw error;
    }
    return { status: "duplicate", id: raced.id };
  }
  await enqueueNotification(
    bus,
    notification.id,
    input.correlationId ?? notification.id,
    input.now
  );
  return { status: "created", id: notification.id };
}

export interface DeliveryResult {
  status: "sent" | "dropped" | "skipped" | "failed";
  fallbackCreated?: boolean;
  vendorMessageId?: string;
}

export async function deliverNotification(
  prisma: PrismaClient,
  bus: EventBus,
  input: { notificationId: string; now: string }
): Promise<DeliveryResult> {
  const notification = await prisma.notification.findUnique({
    where: { id: input.notificationId }
  });
  if (!notification) {
    return { status: "skipped" };
  }
  if (notification.status === "sent" || notification.status === "delivered") {
    return { status: "skipped", ...(notification.vendorMessageId ? { vendorMessageId: notification.vendorMessageId } : {}) };
  }
  if (notification.status === "failed") {
    return { status: "failed" };
  }

  const application = await getApplication(notification.applicationId);
  const channel = notification.channel as Channel;
  const response = await fetch(`${env.SIMULATOR_URL}${vendorPath(channel)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      applicationId: notification.applicationId,
      to:
        channel === "email"
          ? application?.email
          : application?.phone ?? notification.applicationId,
      template: notification.template,
      revision: notification.revision,
      dedupeKey: notification.dedupeKey,
      attempt: notification.attempts + 1
    }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    throw new Error(`Vendor returned ${response.status} for ${channel}`);
  }
  const body = (await response.json()) as {
    messageId: string;
    dropped: boolean;
    costPaise: number;
  };

  if (body.dropped) {
    await prisma.notification.update({
      where: { id: notification.id },
      data: {
        status: "dropped",
        attempts: { increment: 1 },
        failureReason: "vendor_dropped"
      }
    });
    await appendEvent(prisma, {
      type: "notification.failed",
      producer: "notifications",
      correlationId: notification.id,
      occurredAt: input.now,
      payload: {
        notificationId: notification.id,
        applicationId: notification.applicationId,
        channel,
        reason: "vendor_dropped",
        attempt: notification.attempts + 1
      }
    });

    if (channel === "sms") {
      const fallbackKey = makeDedupeKey(
        notification.applicationId,
        "whatsapp",
        notification.template,
        notification.revision
      );
      const existing = await prisma.notification.findUnique({
        where: { dedupeKey: fallbackKey }
      });
      if (!existing) {
        const fallback = await prisma.notification.create({
          data: {
            id: `ntf_${randomUUID()}`,
            applicationId: notification.applicationId,
            channel: "whatsapp",
            template: notification.template,
            revision: notification.revision,
            dedupeKey: fallbackKey,
            status: "pending",
            attempts: 0,
            nextAttemptAt: new Date(input.now)
          }
        });
        await enqueueNotification(
          bus,
          fallback.id,
          notification.id,
          input.now
        );
        return {
          status: "dropped",
          fallbackCreated: true,
          vendorMessageId: body.messageId
        };
      }
    }

    if (channel === "whatsapp" && notification.attempts + 1 < 6) {
      await prisma.notification.update({
        where: { id: notification.id },
        data: {
          status: "pending",
          nextAttemptAt: new Date(input.now)
        }
      });
      await enqueueNotification(bus, notification.id, notification.id, input.now);
      return { status: "dropped", vendorMessageId: body.messageId };
    }
    if (channel === "whatsapp") {
      // WhatsApp exhausted its retries; SMS is the last channel that still
      // guarantees the candidate is reached.
      const fallbackKey = makeDedupeKey(
        notification.applicationId,
        "sms",
        notification.template,
        notification.revision
      );
      const existing = await prisma.notification.findUnique({
        where: { dedupeKey: fallbackKey }
      });
      if (!existing) {
        const fallback = await prisma.notification.create({
          data: {
            id: `ntf_${randomUUID()}`,
            applicationId: notification.applicationId,
            channel: "sms",
            template: notification.template,
            revision: notification.revision,
            dedupeKey: fallbackKey,
            status: "pending",
            attempts: 0,
            nextAttemptAt: new Date(input.now)
          }
        });
        await enqueueNotification(bus, fallback.id, notification.id, input.now);
        return {
          status: "dropped",
          fallbackCreated: true,
          vendorMessageId: body.messageId
        };
      }
    }
    return { status: "dropped", vendorMessageId: body.messageId };
  }

  await prisma.notification.update({
    where: { id: notification.id },
    data: {
      status: "sent",
      attempts: { increment: 1 },
      vendorMessageId: body.messageId,
      sentAt: new Date(input.now),
      failureReason: null
    }
  });
  await appendEvent(prisma, {
    type: "notification.sent",
    producer: "notifications",
    correlationId: notification.id,
    occurredAt: input.now,
    payload: {
      notificationId: notification.id,
      applicationId: notification.applicationId,
      channel,
      template: notification.template,
      vendorMessageId: body.messageId,
      sentAt: input.now
    }
  });
  return { status: "sent", vendorMessageId: body.messageId };
}

export interface NotificationReceiptResult {
  matched: boolean;
  notificationId?: string;
  status?: "delivered" | "failed";
  fallbackCreated?: boolean;
}

/**
 * WhatsApp (and other asynchronous vendors) report delivery after the send
 * call has already returned. The receipt is matched by vendor message id, so a
 * late receipt still corrects the row even if the notification service
 * restarted or the queue retried the send.
 */
export async function handleNotificationReceipt(
  prisma: PrismaClient,
  bus: EventBus,
  input: {
    vendorMessageId: string;
    status: "delivered" | "failed";
    occurredAt?: string;
    reason?: string;
    now: string;
  }
): Promise<NotificationReceiptResult> {
  const notification = await prisma.notification.findFirst({
    where: { vendorMessageId: input.vendorMessageId }
  });
  if (!notification) {
    return { matched: false };
  }

  if (input.status === "delivered") {
    if (notification.status !== "delivered") {
      await prisma.notification.update({
        where: { id: notification.id },
        data: {
          status: "delivered",
          deliveredAt: new Date(input.occurredAt ?? input.now),
          failureReason: null
        }
      });
      await appendEvent(prisma, {
        type: "notification.delivered",
        producer: "notifications",
        correlationId: notification.id,
        occurredAt: input.now,
        payload: {
          notificationId: notification.id,
          applicationId: notification.applicationId,
          channel: notification.channel,
          template: notification.template,
          vendorMessageId: input.vendorMessageId,
          deliveredAt: input.occurredAt ?? input.now
        }
      });
    }
    return {
      matched: true,
      notificationId: notification.id,
      status: "delivered"
    };
  }

  if (notification.status === "failed") {
    return {
      matched: true,
      notificationId: notification.id,
      status: "failed"
    };
  }

  await prisma.notification.update({
    where: { id: notification.id },
    data: {
      status: "failed",
      failureReason: input.reason ?? "vendor_receipt_failed"
    }
  });
  await appendEvent(prisma, {
    type: "notification.failed",
    producer: "notifications",
    correlationId: notification.id,
    occurredAt: input.now,
    payload: {
      notificationId: notification.id,
      applicationId: notification.applicationId,
      channel: notification.channel,
      reason: input.reason ?? "vendor_receipt_failed",
      attempt: notification.attempts,
      vendorMessageId: input.vendorMessageId,
      template: notification.template
    }
  });

  let fallbackCreated = false;
  if (notification.channel !== "sms") {
    const fallbackKey = makeDedupeKey(
      notification.applicationId,
      "sms",
      notification.template,
      notification.revision
    );
    const existing = await prisma.notification.findUnique({
      where: { dedupeKey: fallbackKey }
    });
    if (!existing) {
      const fallback = await prisma.notification.create({
        data: {
          id: `ntf_${randomUUID()}`,
          applicationId: notification.applicationId,
          channel: "sms",
          template: notification.template,
          revision: notification.revision,
          dedupeKey: fallbackKey,
          status: "pending",
          attempts: 0,
          nextAttemptAt: new Date(input.now)
        }
      });
      await enqueueNotification(bus, fallback.id, notification.id, input.now);
      fallbackCreated = true;
    }
  }

  return {
    matched: true,
    notificationId: notification.id,
    status: "failed",
    ...(fallbackCreated ? { fallbackCreated } : {})
  };
}

export async function deliverDepartmentNotification(
  prisma: PrismaClient,
  input: { notificationId: string; now: string }
): Promise<{ status: "delivered" | "skipped" | "pending"; attempts: number }> {
  const notification = await prisma.departmentNotification.findUnique({
    where: { id: input.notificationId },
    include: { department: true }
  });
  if (!notification) {
    return { status: "skipped", attempts: 0 };
  }
  if (notification.status === "delivered") {
    return { status: "skipped", attempts: notification.attempts };
  }
  if (notification.nextAttemptAt.toISOString() > input.now) {
    return { status: "pending", attempts: notification.attempts };
  }
  try {
    // Department endpoints are simulated locally. Keep the path from the
    // department record but resolve it against the configured simulator so the
    // same seed works on the host and inside Docker.
    let endpoint = notification.department.endpointUrl;
    try {
      const parsed = new URL(endpoint);
      endpoint = `${env.SIMULATOR_URL}${parsed.pathname}`;
    } catch {
      endpoint = `${env.SIMULATOR_URL}/departments/${notification.departmentId}`;
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pariksha-signature": notification.signature,
        "x-pariksha-revision": String(notification.revision)
      },
      body: notification.payload,
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      throw new Error(`Department endpoint returned ${response.status}`);
    }
    await prisma.departmentNotification.update({
      where: { id: notification.id },
      data: {
        status: "delivered",
        attempts: { increment: 1 },
        deliveredAt: new Date(input.now),
        lastError: null
      }
    });
    await appendEvent(prisma, {
      type: "department.notification.delivered",
      producer: "notifications",
      correlationId: notification.id,
      occurredAt: input.now,
      payload: {
        notificationId: notification.id,
        departmentId: notification.departmentId,
        deliveredAt: input.now,
        attempt: notification.attempts + 1
      }
    });
    return { status: "delivered", attempts: notification.attempts + 1 };
  } catch (error) {
    const attempts = notification.attempts + 1;
    const backoffMinutes = Math.min(24 * 60, 2 ** attempts);
    await prisma.departmentNotification.update({
      where: { id: notification.id },
      data: {
        attempts,
        status: attempts >= 20 ? "failed" : "pending",
        lastError: error instanceof Error ? error.message : String(error),
        nextAttemptAt: new Date(
          new Date(input.now).getTime() + backoffMinutes * 60_000
        )
      }
    });
    throw error;
  }
}

export async function createDepartmentCampaign(
  prisma: PrismaClient,
  input: { revision: number; reason: string; now: string }
): Promise<{ created: number; departments: number }> {
  const departments = await prisma.department.findMany({
    include: { posts: true }
  });
  const rows = await listTopResultRows(input.revision, 200);
  let created = 0;
  for (const department of departments) {
    for (const post of department.posts) {
      const candidateIds = rows
        .slice(0, post.vacancyCount)
        .map((row) => row.applicationId);
      const selectionHash = signDepartmentPayload(
        department.signingSecret,
        candidateIds.join(",")
      ).slice(0, 16);
      const payload = JSON.stringify({
        departmentId: department.id,
        postId: post.id,
        revision: input.revision,
        reason: input.reason,
        candidateIds,
        selectionHash
      });
      const id = `dept_${department.id}_${post.id}_r${input.revision}`;
      const existing = await prisma.departmentNotification.findUnique({
        where: { id }
      });
      if (existing) {
        continue;
      }
      await prisma.departmentNotification.create({
        data: {
          id,
          departmentId: department.id,
          postId: post.id,
          revision: input.revision,
          selectionHash,
          payload,
          signature: signDepartmentPayload(department.signingSecret, payload),
          status: "pending",
          attempts: 0,
          nextAttemptAt: new Date(input.now)
        }
      });
      created += 1;
    }
  }
  return { created, departments: departments.length };
}

/**
 * Recovers notifications that were created but whose queue job was never
 * published, and notifications whose queue retries were exhausted. The row is
 * leased by moving nextAttemptAt forward before the enqueue, so a crash between
 * the two only delays the retry; it never loses the notification.
 */
export async function sweepPendingNotifications(
  prisma: PrismaClient,
  bus: EventBus,
  input: { now: string; limit?: number }
): Promise<number> {
  const nowDate = new Date(input.now);
  const due = await prisma.notification.findMany({
    where: { status: "pending", nextAttemptAt: { lte: nowDate } },
    orderBy: { nextAttemptAt: "asc" },
    take: input.limit ?? 100
  });
  let enqueued = 0;
  for (const notification of due) {
    const leased = await prisma.notification.updateMany({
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
    await enqueueNotification(
      bus,
      notification.id,
      `notification_sweep_${notification.id}`,
      input.now
    );
    enqueued += 1;
  }
  return enqueued;
}
