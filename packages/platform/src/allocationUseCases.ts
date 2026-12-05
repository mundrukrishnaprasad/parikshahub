import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@parikshahub/db";
import {
  allocateSeats,
  cancelCentre,
  REISSUE_PRIORITY,
  type AccessibilityNeed,
  type AllocationCandidate,
  type AllocationCentre,
  type AllocationResult,
  type CancellationResult,
  type SeatAssignment
} from "@parikshahub/domain";
import type { EventBus } from "@parikshahub/bus";
import { listApplicationsForShift } from "./applicationDirectory.js";
import { appendEvent } from "./outbox.js";
import { QUEUES } from "@parikshahub/shared";

export interface AllocationInput {
  candidates: AllocationCandidate[];
  centres: AllocationCentre[];
  applications: Array<{ id: string; name: string }>;
}

function parsePreferences(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function asAccessibility(value: string): AccessibilityNeed {
  return value === "ground_floor" || value === "scribe" ? value : "none";
}

export async function loadAllocationInput(
  prisma: PrismaClient,
  shiftId: string
): Promise<AllocationInput> {
  const applications = await listApplicationsForShift(shiftId, ["paid", "waived"]);
  const centres = await prisma.centre.findMany({ orderBy: { id: "asc" } });
  return {
    applications: applications.map((application) => ({
      id: application.id,
      name: application.name
    })),
    candidates: applications.map((application) => ({
      applicationId: application.id,
      submittedAt: application.submittedAt,
      districtPreferences: parsePreferences(application.districtPreferences),
      accessibility: asAccessibility(application.accessibility)
    })),
    centres: centres.map((centre) => ({
      centreId: centre.id,
      districtId: centre.districtId,
      seats: centre.seats,
      accessibleSeats: centre.accessibleSeats,
      scribeSeats: centre.scribeSeats,
      cancelled: centre.cancelled
    }))
  };
}

export interface AllocationRunSummary {
  runId: string;
  shiftId: string;
  inputHash: string;
  assigned: number;
  unallocated: number;
  assignments: SeatAssignment[];
  unallocatedCandidates: AllocationResult["unallocated"];
}

/**
 * Runs allocation and replaces the shift's seat map atomically. Running it
 * twice on unchanged input produces the same input hash and the same seat for
 * every candidate.
 */
export async function runAllocation(
  prisma: PrismaClient,
  input: { shiftId: string; reason?: "initial" | "rerun" | "centre_cancelled"; runId?: string }
): Promise<AllocationRunSummary> {
  const { candidates, centres } = await loadAllocationInput(prisma, input.shiftId);
  const runId = input.runId ?? `run_${randomUUID()}`;
  const result = allocateSeats(candidates, centres, {
    shiftId: input.shiftId,
    runId
  });

  await prisma.$transaction(
    async (tx) => {
      await tx.allocationRun.create({
        data: {
          id: runId,
          runId,
          shiftId: input.shiftId,
          reason: input.reason ?? "initial",
          inputHash: result.inputHash,
          assigned: result.assignments.length,
          unallocated: result.unallocated.length
        }
      });
      await tx.allocation.deleteMany({ where: { shiftId: input.shiftId } });
      for (let index = 0; index < result.assignments.length; index += 5_000) {
        const chunk = result.assignments.slice(index, index + 5_000);
        await tx.allocation.createMany({
          data: chunk.map((assignment) => ({
            id: `alloc_${assignment.applicationId}_${input.shiftId}`,
            applicationId: assignment.applicationId,
            centreId: assignment.centreId,
            districtId: assignment.districtId,
            shiftId: assignment.shiftId,
            seatNumber: assignment.seatNumber,
            preferenceRank: assignment.preferenceRank,
            accessibility: assignment.accessibility,
            runId
          }))
        });
      }
      await appendEvent(tx, {
        type: "allocation.completed",
        producer: "exam",
        correlationId: runId,
        occurredAt: new Date().toISOString(),
        payload: {
          runId,
          shiftId: input.shiftId,
          assigned: result.assignments.length,
          unallocated: result.unallocated.length,
          completedAt: new Date().toISOString()
        }
      });
    },
    { maxWait: 15_000, timeout: 120_000 }
  );

  return {
    runId,
    shiftId: input.shiftId,
    inputHash: result.inputHash,
    assigned: result.assignments.length,
    unallocated: result.unallocated.length,
    assignments: result.assignments,
    unallocatedCandidates: result.unallocated
  };
}

function assignmentFromRow(row: {
  applicationId: string;
  centreId: string;
  districtId: string;
  shiftId: string;
  seatNumber: number;
  preferenceRank: number;
  accessibility: string;
  runId: string;
}): SeatAssignment {
  return {
    applicationId: row.applicationId,
    centreId: row.centreId,
    districtId: row.districtId,
    shiftId: row.shiftId,
    seatNumber: row.seatNumber,
    preferenceRank: row.preferenceRank,
    accessibility: asAccessibility(row.accessibility),
    runId: row.runId
  };
}

export interface CancellationSummary {
  centreId: string;
  shiftId: string;
  shiftIds: string[];
  moved: number;
  unallocated: number;
  invalidatedCards: number;
  jobsEnqueued: number;
  runId: string;
}

/**
 * Cancels one centre and moves only the candidates seated there. A centre can
 * host candidates from more than one shift, so each affected shift is
 * reallocated inside its own seat map; candidates in other shifts keep their
 * existing seats and cards. Old cards are invalidated and replacement jobs are
 * enqueued at reissue priority, ahead of bulk work.
 */
export async function cancelCentreAndReissue(
  prisma: PrismaClient,
  bus: EventBus,
  input: { centreId: string; now: string }
): Promise<CancellationSummary> {
  const centre = await prisma.centre.findUnique({ where: { id: input.centreId } });
  if (!centre) {
    throw new Error(`Unknown centre ${input.centreId}`);
  }
  if (centre.cancelled) {
    throw new Error(`Centre ${input.centreId} is already cancelled`);
  }

  const allocationRows = await prisma.allocation.findMany({
    where: { centreId: input.centreId },
    select: { shiftId: true }
  });
  const shiftIds = [...new Set(allocationRows.map((row) => row.shiftId))].sort();
  if (shiftIds.length === 0) {
    shiftIds.push("shift-1");
  }

  const runId = `cancel_${randomUUID()}`;
  const cancellations: Array<{ shiftId: string; cancellation: CancellationResult }> = [];
  const affectedIds = new Set<string>();
  const affectedByShift = new Map<string, string[]>();
  let moved = 0;
  let unallocated = 0;

  for (const shiftId of shiftIds) {
    const { candidates, centres } = await loadAllocationInput(prisma, shiftId);
    const allShiftRows = await prisma.allocation.findMany({ where: { shiftId } });
    const allocatedIds = new Set(allShiftRows.map((row) => row.applicationId));
    const previous: AllocationResult = {
      runId: allShiftRows[0]?.runId ?? "previous",
      shiftId,
      assignments: allShiftRows.map(assignmentFromRow),
      unallocated: candidates
        .filter((candidate) => !allocatedIds.has(candidate.applicationId))
        .map((candidate) => ({
          applicationId: candidate.applicationId,
          reason: "no_capacity_in_preferences" as const
        })),
      centreUsage: {},
      inputHash: "previous"
    };
    const cancellation = cancelCentre(previous, candidates, centres, input.centreId, {
      shiftId,
      runId: `${runId}_${shiftId}`
    });
    cancellations.push({ shiftId, cancellation });
    const affected = cancellation.invalidatedCardApplicationIds;
    affectedByShift.set(shiftId, affected);
    for (const applicationId of affected) {
      affectedIds.add(applicationId);
    }
    moved += cancellation.moved.length;
    unallocated += cancellation.unallocated.length;
  }

  const latestCards = await prisma.admitCard.findMany({
    where: { applicationId: { in: [...affectedIds] }, status: "ready" },
    orderBy: [{ applicationId: "asc" }, { version: "desc" }]
  });
  const latestByApplication = new Map<string, (typeof latestCards)[number]>();
  for (const card of latestCards) {
    if (!latestByApplication.has(card.applicationId)) {
      latestByApplication.set(card.applicationId, card);
    }
  }

  const jobs: Array<{ applicationId: string; version: number }> = [];
  await prisma.$transaction(
    async (tx) => {
      await tx.centre.update({
        where: { id: input.centreId },
        data: { cancelled: true, cancelledAt: new Date(input.now) }
      });
      await tx.allocation.deleteMany({ where: { centreId: input.centreId } });

      for (const { shiftId, cancellation } of cancellations) {
        const shiftRunId = `${runId}_${shiftId}`;
        for (const assignment of cancellation.moved) {
          await tx.allocation.upsert({
            where: { applicationId: assignment.applicationId },
            update: {
              centreId: assignment.centreId,
              districtId: assignment.districtId,
              shiftId: assignment.shiftId,
              seatNumber: assignment.seatNumber,
              preferenceRank: assignment.preferenceRank,
              accessibility: assignment.accessibility,
              runId: shiftRunId
            },
            create: {
              id: `alloc_${assignment.applicationId}_${shiftId}`,
              applicationId: assignment.applicationId,
              centreId: assignment.centreId,
              districtId: assignment.districtId,
              shiftId: assignment.shiftId,
              seatNumber: assignment.seatNumber,
              preferenceRank: assignment.preferenceRank,
              accessibility: assignment.accessibility,
              runId: shiftRunId
            }
          });
        }
        await tx.allocationRun.create({
          data: {
            id: shiftRunId,
            runId: shiftRunId,
            shiftId,
            reason: "centre_cancelled",
            inputHash: cancellation.result.inputHash,
            assigned: cancellation.result.assignments.length,
            unallocated: cancellation.result.unallocated.length
          }
        });
      }

      await appendEvent(tx, {
        type: "centre.cancelled",
        producer: "exam",
        correlationId: runId,
        occurredAt: input.now,
        payload: {
          centreId: centre.id,
          districtId: centre.districtId,
          cancelledAt: input.now
        }
      });

      for (const applicationId of affectedIds) {
        const current = latestByApplication.get(applicationId);
        const version = (current?.version ?? 0) + 1;
        const replacementId = `ac_${applicationId}_v${version}`;
        if (current) {
          await tx.admitCard.update({
            where: { id: current.id },
            data: {
              status: "invalid",
              invalidatedAt: new Date(input.now),
              replacedBy: replacementId
            }
          });
          await appendEvent(tx, {
            type: "admitcard.invalidated",
            producer: "exam",
            correlationId: runId,
            occurredAt: input.now,
            payload: {
              admitCardId: current.id,
              applicationId,
              replacedBy: replacementId,
              reason: "centre_cancelled"
            }
          });
        }
        await tx.admitCardJob.upsert({
          where: { applicationId_version: { applicationId, version } },
          update: {
            priority: REISSUE_PRIORITY,
            reason: "centre_cancelled",
            status: "pending"
          },
          create: {
            id: `job_${applicationId}_v${version}`,
            applicationId,
            version,
            priority: REISSUE_PRIORITY,
            reason: "centre_cancelled",
            status: "pending"
          }
        });
        jobs.push({ applicationId, version });
        await appendEvent(tx, {
          type: "notification.requested",
          producer: "exam",
          correlationId: runId,
          occurredAt: input.now,
          payload: {
            notificationId: `notif_centre_cancel_${applicationId}`,
            applicationId,
            channel: "sms",
            template: "centre_cancelled",
            revision: 1
          }
        });
      }

      for (const { shiftId } of cancellations) {
        const applicationIds = affectedByShift.get(shiftId) ?? [];
        if (applicationIds.length === 0) {
          continue;
        }
        await appendEvent(tx, {
          type: "admitcard.batch.requested",
          producer: "exam",
          correlationId: runId,
          occurredAt: input.now,
          payload: {
            batchId: `${runId}_${shiftId}`,
            shiftId,
            priority: REISSUE_PRIORITY,
            applicationIds
          }
        });
      }
    },
    { maxWait: 15_000, timeout: 120_000 }
  );

  for (const job of jobs) {
    await bus.enqueue(
      QUEUES.admitCard,
      {
        id: randomUUID(),
        kind: "admitcard",
        payload: {
          applicationId: job.applicationId,
          version: job.version,
          reason: "centre_cancelled"
        },
        correlationId: runId,
        enqueuedAt: input.now
      },
      { priority: 9 }
    );
  }

  return {
    centreId: input.centreId,
    shiftId: shiftIds.length === 1 ? shiftIds[0]! : "multiple",
    shiftIds,
    moved,
    unallocated,
    invalidatedCards: latestByApplication.size,
    jobsEnqueued: jobs.length,
    runId
  };
}
