import "dotenv/config";
import { randomUUID, scryptSync } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  allocateSeats,
  buildMerit,
  computeNormalisation,
  emptyGenerationState,
  planBulkGeneration,
  runGeneration,
  scoreSheets,
  sheetChecksum,
  type AllocationCandidate,
  type AllocationCentre,
  type AnswerKeyVersion,
  type CandidateInfo,
  type SeatAssignment,
  type SheetAnswers
} from "@parikshahub/domain";

const prisma = new PrismaClient();

const ADMIT_SECRET = process.env.ADMIT_CARD_SECRET ?? "dev-admit-card-secret";
const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? "pariksha123";

function hashPassword(password: string): string {
  const salt = randomUUID();
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

function seededUnit(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const DISTRICTS = ["d1", "d2", "d3"] as const;
const SHIFTS = [
  { id: "shift-1", paperCode: "PAPER-A", startsAt: new Date("2026-12-20T04:30:00.000Z") },
  { id: "shift-2", paperCode: "PAPER-B", startsAt: new Date("2026-12-20T09:30:00.000Z") },
  { id: "shift-3", paperCode: "PAPER-C", startsAt: new Date("2026-12-21T04:30:00.000Z") }
];

const CENTRES: AllocationCentre[] = [
  { centreId: "c1", districtId: "d1", seats: 200, accessibleSeats: 20, scribeSeats: 8 },
  { centreId: "c2", districtId: "d1", seats: 180, accessibleSeats: 18, scribeSeats: 6 },
  { centreId: "c3", districtId: "d2", seats: 220, accessibleSeats: 22, scribeSeats: 8 },
  { centreId: "c4", districtId: "d2", seats: 160, accessibleSeats: 16, scribeSeats: 6 },
  { centreId: "c5", districtId: "d3", seats: 240, accessibleSeats: 24, scribeSeats: 10 },
  { centreId: "c6", districtId: "d3", seats: 140, accessibleSeats: 14, scribeSeats: 5 }
];

const CENTRE_NAMES: Record<string, string> = {
  c1: "Saptagiri Government Degree College, Vijayawada",
  c2: "Krishna District Girls High School, Machilipatnam",
  c3: "Sri Venkateswara Junior College, Guntur",
  c4: "Amaravati Public School, Tenali",
  c5: "Saptagiri Model School, Tirupati",
  c6: "Rayalaseema Government College, Kadapa"
};

const DEPARTMENT_NAMES: Record<string, string> = {
  d1: "Revenue Department",
  d2: "Health Department",
  d3: "Education Department"
};

function answersForQuestion(questionId: number, correct: string): string | null {
  if (questionId === 149) {
    return null;
  }
  if (questionId === 151) {
    return null;
  }
  return correct;
}

async function main(): Promise<void> {
  const existing = await prisma.application.count();
  if (existing > 0 && process.env.SEED_FORCE !== "1") {
    console.log("[seed] demo data already present; set SEED_FORCE=1 to replace it");
    return;
  }

  if (existing > 0) {
    await prisma.resultRow.deleteMany();
    await prisma.resultRevision.deleteMany();
    await prisma.notification.deleteMany();
    await prisma.departmentNotification.deleteMany();
    await prisma.post.deleteMany();
    await prisma.department.deleteMany();
    await prisma.score.deleteMany();
    await prisma.sheet.deleteMany();
    await prisma.answerKey.deleteMany();
    await prisma.normalisation.deleteMany();
    await prisma.admitCardJob.deleteMany();
    await prisma.admitCard.deleteMany();
    await prisma.allocation.deleteMany();
    await prisma.allocationRun.deleteMany();
    await prisma.attendance.deleteMany();
    await prisma.objection.deleteMany();
    await prisma.feeRefund.deleteMany();
    await prisma.feePayment.deleteMany();
    await prisma.feeWaiver.deleteMany();
    await prisma.application.deleteMany();
    await prisma.centre.deleteMany();
    await prisma.shift.deleteMany();
    await prisma.user.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await prisma.inboxEvent.deleteMany();
    await prisma.auditLog.deleteMany();
    await prisma.scenarioRun.deleteMany();
  }

  await prisma.shift.createMany({ data: SHIFTS, skipDuplicates: true });
  await prisma.centre.createMany({
    data: CENTRES.map((centre) => ({
      id: centre.centreId,
      districtId: centre.districtId,
      name: CENTRE_NAMES[centre.centreId]!,
      seats: centre.seats,
      accessibleSeats: centre.accessibleSeats,
      scribeSeats: centre.scribeSeats
    })),
    skipDuplicates: true
  });

  const departments = Object.entries(DEPARTMENT_NAMES).map(([id, name], index) => ({
    id,
    name,
    endpointUrl: `http://simulators:4200/departments/${id}`,
    signingSecret: `dept-secret-${id}`
  }));
  await prisma.department.createMany({ data: departments, skipDuplicates: true });
  await prisma.post.createMany({
    data: departments.map((department, index) => ({
      id: `post_${department.id}`,
      departmentId: department.id,
      name: `${department.name} post group ${index + 1}`,
      vacancyCount: 20 + index * 10
    })),
    skipDuplicates: true
  });

  const users = [
    { id: "app_0001", email: "candidate@parikshahub.local", name: "Demo Candidate", role: "candidate", departmentId: null, centreId: null },
    { id: "finance_1", email: "finance@parikshahub.local", name: "Finance Officer", role: "finance", departmentId: null, centreId: null },
    { id: "controller_1", email: "controller@parikshahub.local", name: "Controller of Examinations", role: "controller", departmentId: null, centreId: null },
    { id: "scanner_1", email: "scanner@parikshahub.local", name: "Scanning Agency", role: "scanner", departmentId: null, centreId: "hub-1" },
    { id: "expert_1", email: "expert@parikshahub.local", name: "Subject Expert", role: "expert", departmentId: null, centreId: null },
    { id: "dept_user_1", email: "department@parikshahub.local", name: "Revenue Department User", role: "department", departmentId: "d1", centreId: null },
    { id: "admin_1", email: "admin@parikshahub.local", name: "Platform Admin", role: "admin", departmentId: null, centreId: null }
  ];
  const passwordHash = hashPassword(DEMO_PASSWORD);
  await prisma.user.createMany({
    data: users.map((user) => ({ ...user, passwordHash })),
    skipDuplicates: true
  });

  const rng = seededUnit(20261205);
  const applications: Array<{
    id: string;
    applicantId: string;
    name: string;
    dateOfBirth: Date;
    phone: string;
    email: string;
    districtPreferences: string[];
    accessibility: "none" | "ground_floor" | "scribe";
    shiftId: string;
    photoVersion: number;
    feeStatus: string;
    submittedAt: Date;
  }> = [];

  for (let index = 1; index <= 120; index += 1) {
    const id = `app_${String(index).padStart(4, "0")}`;
    const accessibility = index % 25 === 0 ? "scribe" : index % 10 === 0 ? "ground_floor" : "none";
    const rotation = index % 3;
    const preferences = [
      DISTRICTS[rotation]!,
      DISTRICTS[(rotation + 1) % 3]!,
      DISTRICTS[(rotation + 2) % 3]!
    ];
    const waived = index % 40 === 0;
    applications.push({
      id,
      applicantId: `cand_${String(index).padStart(4, "0")}`,
      name: `Demo Candidate ${String(index).padStart(4, "0")}`,
      dateOfBirth: new Date(Date.UTC(1990 + (index % 12), index % 12, (index % 27) + 1)),
      phone: `900000${String(index).padStart(4, "0")}`,
      email: `candidate${String(index).padStart(4, "0")}@example.test`,
      districtPreferences: preferences,
      accessibility,
      shiftId: SHIFTS[(index - 1) % SHIFTS.length]!.id,
      photoVersion: 1,
      feeStatus: waived ? "waived" : "paid",
      submittedAt: new Date(Date.UTC(2026, 10, 1, 10, 0, index))
    });
  }

  await prisma.application.createMany({
    data: applications.map((application) => ({
      ...application,
      category: "general",
      status: "submitted"
    })),
    skipDuplicates: true
  });

  for (const application of applications) {
    if (application.feeStatus === "waived") {
      await prisma.feeWaiver.upsert({
        where: { applicationId: application.id },
        update: {},
        create: { applicationId: application.id, reason: "Eligible category waiver" }
      });
    } else {
      await prisma.feePayment.upsert({
        where: { gatewayPaymentId: `gw_demo_${application.id}` },
        update: {},
        create: {
          id: `pay_demo_${application.id}`,
          applicationId: application.id,
          gatewayPaymentId: `gw_demo_${application.id}`,
          purpose: "exam",
          amountPaise: 50_000,
          status: "succeeded",
          receivedAt: application.submittedAt,
          updatedAt: application.submittedAt
        }
      });
    }
  }

  const allocationCandidatesByShift = new Map<string, AllocationCandidate[]>();
  for (const shift of SHIFTS) {
    allocationCandidatesByShift.set(
      shift.id,
      applications
        .filter((application) => application.shiftId === shift.id)
        .map((application) => ({
          applicationId: application.id,
          submittedAt: application.submittedAt.toISOString(),
          districtPreferences: application.districtPreferences,
          accessibility: application.accessibility
        }))
    );
  }

  const allAssignments: SeatAssignment[] = [];
  for (const shift of SHIFTS) {
    const candidates = allocationCandidatesByShift.get(shift.id) ?? [];
    const runId = `seed-run-${shift.id}`;
    const allocation = allocateSeats(candidates, CENTRES, {
      shiftId: shift.id,
      runId
    });
    allAssignments.push(...allocation.assignments);
    await prisma.allocationRun.upsert({
      where: { runId },
      update: {},
      create: {
        id: randomUUID(),
        runId,
        shiftId: shift.id,
        reason: "initial",
        inputHash: allocation.inputHash,
        assigned: allocation.assignments.length,
        unallocated: allocation.unallocated.length
      }
    });
    for (const assignment of allocation.assignments) {
      await prisma.allocation.upsert({
        where: { applicationId: assignment.applicationId },
        update: {
          centreId: assignment.centreId,
          districtId: assignment.districtId,
          shiftId: assignment.shiftId,
          seatNumber: assignment.seatNumber,
          preferenceRank: assignment.preferenceRank,
          accessibility: assignment.accessibility,
          runId: assignment.runId
        },
        create: {
          id: randomUUID(),
          applicationId: assignment.applicationId,
          centreId: assignment.centreId,
          districtId: assignment.districtId,
          shiftId: assignment.shiftId,
          seatNumber: assignment.seatNumber,
          preferenceRank: assignment.preferenceRank,
          accessibility: assignment.accessibility,
          runId: assignment.runId
        }
      });
    }
  }

  const cardState = runGeneration(
    planBulkGeneration(
      allAssignments.map((assignment) => ({
        applicationId: assignment.applicationId,
        centreId: assignment.centreId,
        districtId: assignment.districtId,
        shiftId: assignment.shiftId,
        accessibility: assignment.accessibility
      })),
      emptyGenerationState()
    ),
    { secret: ADMIT_SECRET, now: "2026-12-05T10:00:00.000Z" }
  ).state;
  const applicationNameById = new Map(
    applications.map((application) => [application.id, application.name])
  );
  for (const card of cardState.cards) {
    await prisma.admitCard.upsert({
      where: { applicationId_version: { applicationId: card.applicationId, version: card.version } },
      update: {
        candidateName: applicationNameById.get(card.applicationId) ?? "Candidate"
      },
      create: {
        id: card.id,
        applicationId: card.applicationId,
        version: card.version,
        status: card.status,
        centreId: card.centreId,
        districtId: card.districtId,
        shiftId: card.shiftId,
        candidateName: applicationNameById.get(card.applicationId) ?? "Candidate",
        photoVersion: card.photoVersion,
        objectKey: card.objectKey,
        qrToken: card.qrToken,
        accessibility: card.accessibility,
        issuedAt: card.issuedAt ? new Date(card.issuedAt) : null,
        invalidatedAt: card.invalidatedAt ? new Date(card.invalidatedAt) : null,
        replacedBy: card.replacedBy
      }
    });
  }

  const answerKeys: AnswerKeyVersion[] = SHIFTS.map((shift) => ({
    id: `key_${shift.id}_v1`,
    shiftId: shift.id,
    version: 1,
    status: "final",
    publishedAt: "2026-12-20T12:00:00.000Z",
    reason: "Final key after expert review",
    questions: Array.from({ length: 150 }, (_, index) => {
      const questionId = index + 1;
      const accepted = questionId === 7 ? ["A", "B"] : [["A", "B", "C", "D"][questionId % 4]!];
      return { questionId, accepted, ...(questionId === 150 ? { dropped: true } : {}) };
    })
  }));

  for (const key of answerKeys) {
    await prisma.answerKey.upsert({
      where: { shiftId_version: { shiftId: key.shiftId, version: key.version } },
      update: {},
      create: {
        id: key.id,
        shiftId: key.shiftId,
        version: key.version,
        status: key.status,
        questions: key.questions,
        publishedAt: new Date(key.publishedAt),
        reason: key.reason
      }
    });
  }

  const sheets: SheetAnswers[] = [];
  for (let index = 0; index < 90; index += 1) {
    const application = applications[index]!;
    const key = answerKeys.find((candidate) => candidate.shiftId === application.shiftId)!;
    const answers: Record<number, string | null> = {};
    for (const question of key.questions) {
      const roll = rng();
      if (roll < 0.1) {
        answers[question.questionId] = null;
      } else if (roll < 0.3) {
        const wrong = ["A", "B", "C", "D"].filter(
          (option) => !question.accepted.includes(option)
        );
        answers[question.questionId] = wrong[Math.floor(rng() * wrong.length)] ?? "D";
      } else {
        answers[question.questionId] = answersForQuestion(
          question.questionId,
          question.accepted[0]!
        );
      }
    }
    const sheetId = `sheet_${String(index + 1).padStart(5, "0")}`;
    const imageKey = `sheets/${sheetId}.png`;
    await prisma.sheet.upsert({
      where: { sheetId },
      update: {},
      create: {
        id: randomUUID(),
        sheetId,
        hubId: `hub-${(index % 3) + 1}`,
        batchId: `batch-${Math.floor(index / 30) + 1}`,
        applicationId: application.id,
        shiftId: application.shiftId,
        imageKey,
        checksum: sheetChecksum(sheetId, imageKey),
        answers,
        status: "received",
        receivedAt: new Date("2026-12-21T02:00:00.000Z")
      }
    });
    sheets.push({
      sheetId,
      applicationId: application.id,
      shiftId: application.shiftId,
      imageKey,
      answers
    });
  }

  const keysByShift = Object.fromEntries(answerKeys.map((key) => [key.shiftId, key]));
  const scores = scoreSheets(sheets, keysByShift, "2026-12-22T10:00:00.000Z");
  for (const score of scores) {
    const sheet = await prisma.sheet.findUnique({ where: { sheetId: score.sheetId } });
    if (!sheet) {
      continue;
    }
    await prisma.score.upsert({
      where: { sheetId_keyVersionId: { sheetId: sheet.id, keyVersionId: score.keyVersionId } },
      update: {},
      create: {
        id: randomUUID(),
        sheetId: sheet.id,
        applicationId: score.applicationId,
        shiftId: score.shiftId,
        correct: score.correct,
        wrong: score.wrong,
        blank: score.blank,
        dropped: score.dropped,
        rawMarks: score.rawMarks,
        keyVersionId: score.keyVersionId,
        sheetImageKey: score.sheetImageKey,
        scoredAt: new Date(score.scoredAt)
      }
    });
    await prisma.sheet.update({ where: { id: sheet.id }, data: { status: "scored", scoredAt: new Date(score.scoredAt) } });
  }

  const normalisation = computeNormalisation(scores, {
    id: "norm_seed_v1",
    version: 1,
    computedAt: "2026-12-22T11:00:00.000Z",
    keyVersionIds: Object.fromEntries(answerKeys.map((key) => [key.shiftId, key.id]))
  });
  await prisma.normalisation.upsert({
    where: { version: normalisation.version },
    update: {},
    create: {
      id: normalisation.id,
      version: normalisation.version,
      shiftStatistics: normalisation.shiftStatistics,
      overallMean: normalisation.overallMean,
      overallStandardDeviation: normalisation.overallStandardDeviation,
      computedAt: new Date(normalisation.computedAt),
      keyVersionIds: normalisation.keyVersionIds
    }
  });

  const candidateInfo: Record<string, CandidateInfo> = {};
  for (const application of applications) {
    candidateInfo[application.id] = {
      applicationId: application.id,
      dateOfBirth: application.dateOfBirth.toISOString().slice(0, 10),
      name: application.name
    };
  }
  const merit = buildMerit(scores, candidateInfo, normalisation);
  await prisma.resultRevision.upsert({
    where: { revision: 1 },
    update: {},
    create: {
      id: "result_revision_1",
      revision: 1,
      reason: "Initial publication",
      publishedAt: new Date("2026-12-24T10:00:00.000Z"),
      announcedAt: new Date("2026-12-24T10:00:00.000Z"),
      normalisationId: normalisation.id,
      keyVersionIds: normalisation.keyVersionIds,
      candidateCount: merit.length
    }
  });
  for (const row of merit) {
    const application = applications.find((candidate) => candidate.id === row.applicationId);
    if (!application) {
      continue;
    }
    await prisma.resultRow.upsert({
      where: { revision_applicationId: { revision: 1, applicationId: row.applicationId } },
      update: {},
      create: {
        id: randomUUID(),
        revision: 1,
        applicationId: row.applicationId,
        sheetId: row.sheetId,
        rank: row.rank,
        normalisedMarks: row.normalisedMarks,
        rawMarks: row.rawMarks,
        wrong: row.wrong,
        dateOfBirth: application.dateOfBirth,
        shiftId: row.shiftId,
        keyVersionId: row.keyVersionId,
        normalisationVersionId: row.normalisationVersionId
      }
    });
  }

  console.log(
    `[seed] ${applications.length} applications, ${allAssignments.length} allocations, ${scores.length} scores, ${merit.length} result rows`
  );
}

main()
  .catch((error) => {
    console.error("[seed] failed", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
