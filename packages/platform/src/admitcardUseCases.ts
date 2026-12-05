import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@parikshahub/db";
import type { EventBus } from "@parikshahub/bus";
import { signCardToken } from "@parikshahub/domain";
import { getApplication } from "./applicationDirectory.js";
import { appendEvent } from "./outbox.js";
import { buildAdmitCardPdf } from "./pdf.js";
import type { ObjectStore } from "./s3.js";
import { QUEUES } from "@parikshahub/shared";

export interface AdmitCardGenerationContext {
  prisma: PrismaClient;
  store: ObjectStore;
  bus: EventBus;
  now: string;
  secret: string;
}

export interface GenerationResult {
  status: "generated" | "skipped";
  cardId?: string;
  objectKey?: string;
  version?: number;
}

/**
 * Generates one admit card. The (applicationId, version) pair is the
 * idempotency key: replaying a job after a crash overwrites the same object and
 * the same row, never creating a duplicate card.
 */
export async function generateAdmitCard(
  context: AdmitCardGenerationContext,
  input: { applicationId: string; version: number }
): Promise<GenerationResult> {
  const job = await context.prisma.admitCardJob.findUnique({
    where: {
      applicationId_version: {
        applicationId: input.applicationId,
        version: input.version
      }
    }
  });
  if (!job) {
    throw new Error(`No admit-card job for ${input.applicationId} v${input.version}`);
  }
  if (job.status === "completed") {
    const card = await context.prisma.admitCard.findUnique({
      where: {
        applicationId_version: {
          applicationId: input.applicationId,
          version: input.version
        }
      }
    });
    return {
      status: "skipped",
      ...(card?.id ? { cardId: card.id } : {}),
      ...(card?.objectKey ? { objectKey: card.objectKey } : {}),
      version: input.version
    };
  }

  const application = await getApplication(input.applicationId);
  const allocation = await context.prisma.allocation.findUnique({
    where: { applicationId: input.applicationId }
  });
  if (!application || !allocation) {
    await context.prisma.admitCardJob.update({
      where: {
        applicationId_version: {
          applicationId: input.applicationId,
          version: input.version
        }
      },
      data: { status: "failed", attempts: { increment: 1 } }
    });
    throw new Error(
      `Cannot generate a card without an application and seat: ${input.applicationId}`
    );
  }
  const centre = await context.prisma.centre.findUnique({
    where: { id: allocation.centreId }
  });
  const shift = await context.prisma.shift.findUnique({
    where: { id: allocation.shiftId }
  });

  const cardId = `ac_${application.id}_v${input.version}`;
  const qrToken = signCardToken(context.secret, {
    id: cardId,
    applicationId: application.id,
    version: input.version
  });
  const objectKey = `admit-cards/${cardId}.pdf`;
  const pdf = buildAdmitCardPdf({
    cardId,
    applicationId: application.id,
    candidateName: application.name,
    version: input.version,
    centreName: centre?.name ?? allocation.centreId,
    centreId: allocation.centreId,
    districtId: allocation.districtId,
    shiftId: allocation.shiftId,
    paperCode: shift?.paperCode,
    startsAt: shift?.startsAt.toISOString(),
    seatNumber: allocation.seatNumber,
    accessibility: allocation.accessibility,
    qrToken,
    issuedAt: context.now,
    photoVersion: application.photoVersion
  });
  await context.store.put(objectKey, pdf, "application/pdf");

  const olderCards = await context.prisma.admitCard.findMany({
    where: {
      applicationId: application.id,
      status: "ready",
      version: { lt: input.version }
    }
  });

  await context.prisma.$transaction(
    async (tx) => {
      for (const older of olderCards) {
        await tx.admitCard.update({
          where: { id: older.id },
          data: {
            status: "invalid",
            invalidatedAt: new Date(context.now),
            replacedBy: cardId
          }
        });
        await appendEvent(tx, {
          type: "admitcard.invalidated",
          producer: "exam",
          correlationId: job.id,
          occurredAt: context.now,
          payload: {
            admitCardId: older.id,
            applicationId: application.id,
            replacedBy: cardId,
            reason: job.reason
          }
        });
      }
      await tx.admitCard.upsert({
        where: {
          applicationId_version: {
            applicationId: application.id,
            version: input.version
          }
        },
        update: {
          status: "ready",
          centreId: allocation.centreId,
          districtId: allocation.districtId,
          shiftId: allocation.shiftId,
          candidateName: application.name,
          photoVersion: application.photoVersion,
          objectKey,
          qrToken,
          accessibility: allocation.accessibility,
          issuedAt: new Date(context.now),
          invalidatedAt: null,
          replacedBy: null
        },
        create: {
          id: cardId,
          applicationId: application.id,
          version: input.version,
          status: "ready",
          centreId: allocation.centreId,
          districtId: allocation.districtId,
          shiftId: allocation.shiftId,
          candidateName: application.name,
          photoVersion: application.photoVersion,
          objectKey,
          qrToken,
          accessibility: allocation.accessibility,
          issuedAt: new Date(context.now)
        }
      });
      await tx.admitCardJob.update({
        where: {
          applicationId_version: {
            applicationId: application.id,
            version: input.version
          }
        },
        data: {
          status: "completed",
          attempts: { increment: 1 }
        }
      });
      await appendEvent(tx, {
        type: "admitcard.generated",
        producer: "exam",
        correlationId: job.id,
        occurredAt: context.now,
        payload: {
          admitCardId: cardId,
          applicationId: application.id,
          version: input.version,
          objectKey,
          qrToken,
          generatedAt: context.now
        }
      });
      if (job.reason !== "bulk") {
        await appendEvent(tx, {
          type: "admitcard.reissued",
          producer: "exam",
          correlationId: job.id,
          occurredAt: context.now,
          payload: {
            admitCardId: cardId,
            applicationId: application.id,
            version: input.version,
            reason: job.reason
          }
        });
      }
      await appendEvent(tx, {
        type: "notification.requested",
        producer: "exam",
        correlationId: job.id,
        occurredAt: context.now,
        payload: {
          notificationId: `notif_card_${cardId}`,
          applicationId: application.id,
          channel: "sms",
          template:
            job.reason === "photo_update"
              ? "admit_card_regenerated"
              : job.reason === "centre_cancelled"
                ? "centre_cancelled"
                : "admit_card_ready",
          revision: input.version
        }
      });
    },
    { maxWait: 15_000, timeout: 60_000 }
  );

  return { status: "generated", cardId, objectKey, version: input.version };
}

/**
 * Repairs a seeded or partially-written card whose database row exists but
 * whose PDF object is missing. This is what makes the demo data work: the seed
 * can create card rows without needing S3 at seed time, and the first download
 * materialises the real PDF.
 */
export async function ensureAdmitCardPdf(
  context: AdmitCardGenerationContext,
  cardId: string
): Promise<{ objectKey: string }> {
  const card = await context.prisma.admitCard.findUnique({ where: { id: cardId } });
  if (!card) {
    throw new Error(`Unknown admit card ${cardId}`);
  }
  if (card.objectKey && (await context.store.exists(card.objectKey))) {
    return { objectKey: card.objectKey };
  }
  const allocation = await context.prisma.allocation.findUnique({
    where: { applicationId: card.applicationId }
  });
  if (!allocation) {
    throw new Error(`No allocation for ${card.applicationId}`);
  }
  const centre = await context.prisma.centre.findUnique({
    where: { id: allocation.centreId }
  });
  const shift = await context.prisma.shift.findUnique({
    where: { id: allocation.shiftId }
  });
  const objectKey = card.objectKey ?? `admit-cards/${card.id}.pdf`;
  const pdf = buildAdmitCardPdf({
    cardId: card.id,
    applicationId: card.applicationId,
    candidateName: card.candidateName || "Candidate",
    version: card.version,
    centreName: centre?.name ?? allocation.centreId,
    centreId: allocation.centreId,
    districtId: allocation.districtId,
    shiftId: allocation.shiftId,
    paperCode: shift?.paperCode,
    startsAt: shift?.startsAt.toISOString(),
    seatNumber: allocation.seatNumber,
    accessibility: allocation.accessibility,
    qrToken: card.qrToken,
    issuedAt: card.issuedAt?.toISOString() ?? context.now,
    photoVersion: card.photoVersion
  });
  await context.store.put(objectKey, pdf, "application/pdf");
  if (!card.objectKey) {
    await context.prisma.admitCard.update({
      where: { id: card.id },
      data: { objectKey }
    });
  }
  return { objectKey };
}

export function admitCardQueuePriority(priority: number): number {
  if (priority >= 200) {
    return 9;
  }
  if (priority >= 100) {
    return 7;
  }
  return 2;
}

export async function enqueueAdmitCardJob(
  bus: EventBus,
  input: {
    applicationId: string;
    version: number;
    priority: number;
    reason: string;
    correlationId?: string;
    now: string;
  }
): Promise<void> {
  await bus.enqueue(
    QUEUES.admitCard,
    {
      id: randomUUID(),
      kind: "admitcard",
      payload: {
        applicationId: input.applicationId,
        version: input.version,
        reason: input.reason
      },
      correlationId: input.correlationId ?? randomUUID(),
      enqueuedAt: input.now
    },
    { priority: admitCardQueuePriority(input.priority) }
  );
}
