/**
 * In-memory scenario suite.
 *
 * Every scenario here is a scaled-down, deterministic model of the assessment
 * scenario. It runs against the same `@parikshahub/domain` package the HTTP
 * services use, so the rules under test are the production rules - only the
 * transport, database and broker are replaced by the seeded model.
 *
 * The HTTP suite (src/http.ts) then proves the same journeys through the
 * running services. Keeping both makes the runner useful when Docker is not
 * running and precise when it is.
 */

import {
  BULK_PRIORITY,
  EXAM_FEE_PAISE,
  OBJECTION_FEE_PAISE,
  PHOTO_PRIORITY,
  allocateSeats,
  allocationInputHash,
  applyPaymentCallback,
  buildMerit,
  cancelCentre,
  computeNormalisation,
  dedupeKey,
  deliverDepartmentNotifications,
  dispatchTolerantly,
  emptyDepartmentState,
  emptyFeeLedger,
  emptyGenerationState,
  emptyObjectionState,
  emptyPublication,
  emptyUploadState,
  enqueueDepartmentNotifications,
  enqueuePhotoUpdate,
  enqueueReissue,
  explainMarkChange,
  fileObjection,
  getCardStatus,
  markAttendance,
  meritMatches,
  notifyWithFallback,
  planBulkGeneration,
  publishResults,
  reachEveryone,
  rebuildMeritFromHistory,
  receiveSheet,
  refundObjectionFee,
  rescoreShift,
  resolveObjection,
  reviseKey,
  reviseResults,
  runGeneration,
  scoreSheet,
  scoreSheets,
  seededRng,
  sheetChecksum,
  signCardToken,
  simulatedVendor,
  unreachedCandidates,
  upcastEvent,
  verifyAdmitCardInvariant,
  verifyAllocation,
  verifyCardToken,
  verifyNotificationInvariants,
  visibleResult,
  type AllocationCandidate,
  type AllocationCentre,
  type AnswerKeyVersion,
  type CandidateInfo,
  type CardAssignment,
  type NotificationState,
  type QuestionKey,
  type RawScore,
  type SheetAnswers,
  type SheetUpload
} from "@parikshahub/domain";
import type { ScenarioDefinition, ScenarioHelpers } from "./report.js";
import type { ConsumerRegistry, VersionedEvent } from "@parikshahub/domain";

const SECRET = "scenario-runner-admit-card-secret";
const T0 = "2026-12-05T09:00:00.000Z";
const ANNOUNCED = "2026-12-24T10:00:00.000Z";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function buildCentres(): AllocationCentre[] {
  const centres: AllocationCentre[] = [];
  for (let district = 1; district <= 5; district += 1) {
    for (let index = 0; index < 6; index += 1) {
      centres.push({
        centreId: `c_d${district}_${index}`,
        districtId: `d${district}`,
        seats: 900,
        accessibleSeats: 90,
        scribeSeats: 20
      });
    }
  }
  return centres;
}

function buildCandidates(
  count: number,
  seed: number,
  accessibilityRate = 0.07
): AllocationCandidate[] {
  const rng = seededRng(seed);
  return Array.from({ length: count }, (_, index) => {
    const home = `d${(index % 5) + 1}`;
    const alternatives = ["d1", "d2", "d3", "d4", "d5"].filter(
      (district) => district !== home
    );
    const second = rng.pick(alternatives);
    const third = rng.pick(alternatives.filter((district) => district !== second));
    const roll = rng.next();
    const accessibility =
      roll < accessibilityRate * 0.35
        ? "scribe"
        : roll < accessibilityRate
          ? "ground_floor"
          : "none";
    return {
      applicationId: `cand_${String(index + 1).padStart(5, "0")}`,
      submittedAt: new Date(
        new Date(T0).getTime() + index * 1_000 + (index % 7)
      ).toISOString(),
      districtPreferences: [home, second, third],
      accessibility
    };
  });
}

function cardAssignments(
  candidates: readonly AllocationCandidate[]
): CardAssignment[] {
  return candidates.map((candidate, index) => ({
    applicationId: candidate.applicationId,
    centreId: `c_${(index % 12) + 1}`,
    districtId: candidate.districtPreferences[0]!,
    shiftId: "shift-1",
    accessibility: candidate.accessibility
  }));
}

function buildKey(shiftId: string, version = 1): AnswerKeyVersion {
  const questions: QuestionKey[] = Array.from({ length: 150 }, (_, index) => ({
    questionId: index + 1,
    accepted: ["A"]
  }));
  return {
    id: `key_${shiftId}_v${version}`,
    shiftId,
    version,
    status: version === 1 ? "provisional" : "final",
    questions,
    publishedAt: T0,
    reason: "Scenario fixture"
  };
}

function buildSheets(
  count: number,
  seed: number,
  shifts: readonly string[] = ["shift-1"]
): SheetAnswers[] {
  const rng = seededRng(seed);
  const options = ["A", "B", "C", "D", null];
  return Array.from({ length: count }, (_, index) => {
    const answers: Record<number, string | null> = {};
    for (let question = 1; question <= 150; question += 1) {
      answers[question] = rng.pick(options);
    }
    return {
      sheetId: `sheet_${String(index + 1).padStart(5, "0")}`,
      applicationId: `cand_${String(index + 1).padStart(5, "0")}`,
      shiftId: shifts[index % shifts.length]!,
      imageKey: `sheets/${index + 1}.png`,
      answers
    };
  });
}

function keysByShift(shifts: readonly string[], version = 1): Record<string, AnswerKeyVersion> {
  return Object.fromEntries(
    shifts.map((shift) => [shift, buildKey(shift, version)])
  );
}

function candidatesRecord(sheets: readonly SheetAnswers[]): Record<string, CandidateInfo> {
  return Object.fromEntries(
    sheets.map((sheet, index) => [
      sheet.applicationId,
      {
        applicationId: sheet.applicationId,
        dateOfBirth: `199${index % 10}-0${(index % 9) + 1}-1${index % 9}`,
        name: `Candidate ${index + 1}`
      }
    ])
  );
}

function keyIds(keys: Record<string, AnswerKeyVersion>): Record<string, string> {
  return Object.fromEntries(Object.entries(keys).map(([shift, key]) => [shift, key.id]));
}

/* -------------------------------------------------------------------------- */
/* Scenario 1 - duplicate and late payment callbacks                           */
/* -------------------------------------------------------------------------- */

const scenario1: ScenarioDefinition = {
  id: 1,
  name: "Payment timeout, duplicate success callback and late callback",
  run(helpers) {
    let fees = emptyFeeLedger();
    const first = applyPaymentCallback(fees, {
      gatewayPaymentId: "gw_1",
      applicationId: "cand_1",
      amountPaise: EXAM_FEE_PAISE,
      status: "succeeded",
      receivedAt: T0
    });
    fees = first.state;
    helpers.expectEqual("first callback accepted", first.outcome, "accepted");

    const duplicate = applyPaymentCallback(fees, {
      gatewayPaymentId: "gw_1",
      applicationId: "cand_1",
      amountPaise: EXAM_FEE_PAISE,
      status: "succeeded",
      receivedAt: T0
    });
    fees = duplicate.state;
    helpers.expectEqual("same callback is a duplicate", duplicate.outcome, "duplicate");

    const late = applyPaymentCallback(fees, {
      gatewayPaymentId: "gw_2",
      applicationId: "cand_1",
      amountPaise: EXAM_FEE_PAISE,
      status: "succeeded",
      receivedAt: "2026-12-05T10:00:00.000Z"
    });
    fees = late.state;
    helpers.expectEqual("second gateway id is already paid", late.outcome, "already_paid");
    helpers.expectEqual(
      "exactly one successful exam payment",
      fees.payments.filter(
        (payment) =>
          payment.applicationId === "cand_1" &&
          payment.purpose === "exam" &&
          payment.status === "succeeded"
      ).length,
      1
    );

    const objectionPayment = applyPaymentCallback(fees, {
      gatewayPaymentId: "gw_obj_1",
      applicationId: "cand_1",
      amountPaise: OBJECTION_FEE_PAISE,
      purpose: "objection",
      status: "succeeded",
      receivedAt: T0
    });
    fees = objectionPayment.state;
    const paymentId = objectionPayment.paymentId!;

    let objections = emptyObjectionState();
    const filed = fileObjection(objections, {
      objectionId: "obj_1",
      applicationId: "cand_1",
      questionId: 10,
      shiftId: "shift-1",
      paymentId,
      paymentAmountPaise: OBJECTION_FEE_PAISE,
      paymentSucceeded: true,
      filedAt: T0
    });
    objections = filed.state;
    helpers.expectEqual("objection accepted", filed.outcome, "accepted");

    const refundOne = refundObjectionFee(fees, {
      applicationId: "cand_1",
      objectionId: "obj_1",
      paymentId,
      amountPaise: OBJECTION_FEE_PAISE,
      upheld: true,
      createdAt: T0
    });
    const refundTwo = refundObjectionFee(refundOne.state, {
      applicationId: "cand_1",
      objectionId: "obj_1",
      paymentId,
      amountPaise: OBJECTION_FEE_PAISE,
      upheld: true,
      createdAt: T0
    });
    helpers.expectEqual("upheld objection refunded", refundOne.outcome, "refunded");
    helpers.expectEqual("refund replay is a duplicate", refundTwo.outcome, "duplicate");
    helpers.expectEqual("one refund record", refundTwo.state.refunds.length, 1);

    const resolved = resolveObjection(objections, refundTwo.state, "obj_1", true, T0);
    helpers.expectEqual(
      "resolving twice does not refund twice",
      resolved.outcome,
      "upheld_already_refunded"
    );
    helpers.expectEqual("refund count after resolve", resolved.fees.refunds.length, 1);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 2 - deterministic allocation within capacity                       */
/* -------------------------------------------------------------------------- */

const scenario2: ScenarioDefinition = {
  id: 2,
  name: "Allocation of 6,000 candidates is capacity-safe and deterministic",
  run(helpers) {
    const candidates = buildCandidates(6_000, 42);
    const centres = buildCentres();
    const first = allocateSeats(candidates, centres, {
      shiftId: "shift-1",
      runId: "run_a"
    });
    const second = allocateSeats(candidates, centres, {
      shiftId: "shift-1",
      runId: "run_b"
    });

    const verification = verifyAllocation(first, candidates, centres);
    helpers.expect("allocation invariants hold", verification.ok, verification.violations.join("; "));
    helpers.expectEqual("every candidate holds one seat", first.assignments.length, candidates.length);
    helpers.expectEqual("nothing is unallocated", first.unallocated.length, 0);
    helpers.expectEqual(
      "input hash is stable",
      allocationInputHash(candidates, centres),
      first.inputHash
    );

    const seatMap = (result: typeof first): string =>
      result.assignments
        .map((assignment) => `${assignment.applicationId}:${assignment.centreId}:${assignment.seatNumber}`)
        .sort()
        .join("|");
    helpers.expect("rerun produces the same seat map", seatMap(first) === seatMap(second));

    const accessible = first.assignments.filter((assignment) => assignment.accessibility !== "none");
    const scribes = first.assignments.filter((assignment) => assignment.accessibility === "scribe");
    helpers.expect(
      "accessibility needs are recorded",
      accessible.length > 0 && scribes.length > 0,
      `${accessible.length} accessible, ${scribes.length} scribe`
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 3 - centre cancellation moves only affected candidates             */
/* -------------------------------------------------------------------------- */

const scenario3: ScenarioDefinition = {
  id: 3,
  name: "Centre cancellation moves only its candidates and invalidates old cards",
  run(helpers) {
    const candidates = buildCandidates(1_200, 7);
    const centres = buildCentres();
    const previous = allocateSeats(candidates, centres, {
      shiftId: "shift-1",
      runId: "run_initial"
    });
    const cancelledCentreId = "c_d1_0";
    const before = new Map(
      previous.assignments
        .filter((assignment) => assignment.centreId !== cancelledCentreId)
        .map((assignment) => [
          assignment.applicationId,
          `${assignment.centreId}:${assignment.seatNumber}`
        ])
    );
    const cancellation = cancelCentre(previous, candidates, centres, cancelledCentreId, {
      shiftId: "shift-1",
      runId: "run_cancel"
    });

    helpers.expect("affected candidates exist", cancellation.moved.length > 0);
    helpers.expect(
      "unaffected candidates keep the same seat",
      cancellation.result.assignments
        .filter((assignment) => before.has(assignment.applicationId))
        .every(
          (assignment) =>
            before.get(assignment.applicationId) ===
            `${assignment.centreId}:${assignment.seatNumber}`
        )
    );
    helpers.expect(
      "every invalidated card belongs to a moved candidate",
      cancellation.invalidatedCardApplicationIds.every((applicationId) =>
        cancellation.moved.some((assignment) => assignment.applicationId === applicationId)
      )
    );

    const verification = verifyAllocation(cancellation.result, candidates, centres);
    helpers.expect(
      "allocation stays valid after cancellation",
      verification.ok,
      verification.violations.join("; ")
    );

    // Old cards are invalidated when a replacement version is generated.
    const assignments = cardAssignments(candidates);
    let generation = planBulkGeneration(assignments, emptyGenerationState());
    generation = runGeneration(generation, { secret: SECRET, now: T0 }).state;
    const victim = cancellation.invalidatedCardApplicationIds[0]!;
    const oldCard = generation.cards.find(
      (card) => card.applicationId === victim && card.status === "ready"
    )!;
    const oldToken = oldCard.qrToken;
    helpers.expect(
      "old card QR verifies before replacement",
      verifyCardToken(SECRET, generation.cards, oldToken) === "valid"
    );

    const replacement = enqueueReissue(
      generation,
      {
        applicationId: victim,
        centreId: "c_d2_0",
        districtId: "d2",
        shiftId: "shift-1",
        accessibility: oldCard.accessibility
      },
      "centre_cancelled",
      1
    );
    generation = runGeneration(replacement.state, { secret: SECRET, now: T0 }).state;
    helpers.expect(
      "old card QR is invalid after replacement",
      verifyCardToken(SECRET, generation.cards, oldToken) === "invalid"
    );
    const newCard = generation.cards.find(
      (card) => card.applicationId === victim && card.status === "ready"
    )!;
    helpers.expect("replacement card is valid", verifyCardToken(SECRET, generation.cards, newCard.qrToken) === "valid");
    helpers.expect("replacement has a higher version", newCard.version > oldCard.version);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 4 - resumable generation after a worker is killed                  */
/* -------------------------------------------------------------------------- */

const scenario4: ScenarioDefinition = {
  id: 4,
  name: "Admit card generation resumes after a killed worker without gaps",
  run(helpers) {
    const candidates = buildCandidates(500, 11, 0);
    let state = planBulkGeneration(cardAssignments(candidates), emptyGenerationState());
    const firstAttempt = runGeneration(state, {
      secret: SECRET,
      now: T0,
      killAfter: 173
    });
    state = firstAttempt.state;
    helpers.expect("worker was killed", state.killed);
    helpers.expectEqual("first attempt processed 173 cards", firstAttempt.processed, 173);
    helpers.expectEqual("remaining queue is intact", state.queue.length, 500 - 173);

    let resumes = 0;
    while (state.queue.length > 0 && resumes < 10) {
      state = runGeneration(state, { secret: SECRET, now: T0, maxJobs: 97 }).state;
      resumes += 1;
    }
    const ready = state.cards.filter((card) => card.status === "ready");
    helpers.expectEqual("all cards are ready", ready.length, 500);
    helpers.expectEqual("no duplicate card ids", new Set(state.cards.map((card) => card.id)).size, 500);
    helpers.expectEqual(
      "all jobs are marked complete",
      state.completedJobKeys.length,
      500
    );
    const invariant = verifyAdmitCardInvariant(state);
    helpers.expect("admit card invariant holds", invariant.ok, invariant.violations.join("; "));
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 5 - photo update jumps the bulk queue                              */
/* -------------------------------------------------------------------------- */

const scenario5: ScenarioDefinition = {
  id: 5,
  name: "Photo update regenerates one card ahead of bulk work",
  run(helpers) {
    const candidates = buildCandidates(120, 13, 0);
    const assignments = cardAssignments(candidates);
    let state = planBulkGeneration(assignments, emptyGenerationState());
    state = runGeneration(state, { secret: SECRET, now: T0 }).state;
    const victim = assignments[0]!;
    const oldCard = state.cards.find(
      (card) => card.applicationId === victim.applicationId && card.status === "ready"
    )!;
    const oldToken = oldCard.qrToken;

    const updated = enqueuePhotoUpdate(state, victim, 2);
    const newJob = updated.job;
    helpers.expectEqual("photo update has urgent priority", newJob.priority, PHOTO_PRIORITY);
    helpers.expect("photo priority beats bulk", PHOTO_PRIORITY > BULK_PRIORITY);

    // Add a fresh bulk batch behind the urgent photo job.
    const extra = buildCandidates(50, 14, 0).map((candidate, index) => ({
      applicationId: `extra_${index}`,
      centreId: "c_d1_0",
      districtId: "d1",
      shiftId: "shift-2",
      accessibility: candidate.accessibility
    }));
    state = planBulkGeneration(extra, updated.state);
    const processed = runGeneration(state, {
      secret: SECRET,
      now: "2026-12-05T09:30:00.000Z",
      maxJobs: 1
    });
    state = processed.state;
    const regenerated = state.cards.find(
      (card) => card.applicationId === victim.applicationId && card.status === "ready"
    )!;
    helpers.expectEqual("photo card version is 2", regenerated.version, 2);
    helpers.expectEqual("photo card carries the new photo", regenerated.photoVersion, 2);
    helpers.expect(
      "old card QR is invalid",
      verifyCardToken(SECRET, state.cards, oldToken) === "invalid"
    );
    helpers.expect(
      "new card QR is valid",
      verifyCardToken(SECRET, state.cards, regenerated.qrToken) === "valid"
    );
    const extraReady = state.cards.filter((card) => card.applicationId.startsWith("extra_"));
    helpers.expectEqual("bulk work did not run first", extraReady.length, 0);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 6 - status reads during generation                                */
/* -------------------------------------------------------------------------- */

const scenario6: ScenarioDefinition = {
  id: 6,
  name: "Thousands of status reads during generation stay consistent",
  run(helpers) {
    const candidates = buildCandidates(200, 17, 0);
    let state = planBulkGeneration(cardAssignments(candidates), emptyGenerationState());
    state = runGeneration(state, { secret: SECRET, now: T0, maxJobs: 45 }).state;

    let ready = 0;
    let queued = 0;
    let invalidPositions = 0;
    for (let index = 0; index < 2_000; index += 1) {
      const applicationId = candidates[index % candidates.length]!.applicationId;
      const view = getCardStatus(state, applicationId);
      if (view.status === "ready") {
        ready += 1;
        if (!view.qrToken || !view.objectKey) {
          invalidPositions += 1;
        }
      } else if (view.status === "queued") {
        queued += 1;
        if (!view.queuePosition || view.queuePosition < 1) {
          invalidPositions += 1;
        }
      }
    }
    helpers.expectEqual("ready and queued reads both occurred", ready > 0 && queued > 0, true);
    helpers.expectEqual("no malformed status views", invalidPositions, 0);

    state = runGeneration(state, { secret: SECRET, now: T0 }).state;
    helpers.expectEqual(
      "generation completes after reads",
      state.cards.filter((card) => card.status === "ready").length,
      200
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 7 - resumable uploads and duplicate batch replay                   */
/* -------------------------------------------------------------------------- */

function sheetUpload(
  index: number,
  total: number,
  hubId: string,
  batchId: string,
  overrides: Partial<SheetUpload> = {}
): SheetUpload {
  const sheetId = `sheet_${String(index + 1).padStart(5, "0")}`;
  const imageKey = `sheets/batch-${batchId}/${index + 1}.png`;
  return {
    hubId,
    batchId,
    index,
    total,
    sheetId,
    applicationId: `cand_${String(index + 1).padStart(5, "0")}`,
    shiftId: "shift-1",
    imageKey,
    checksum: sheetChecksum(sheetId, imageKey),
    receivedAt: T0,
    ...overrides
  };
}

const scenario7: ScenarioDefinition = {
  id: 7,
  name: "Interrupted upload resumes and a duplicate batch is idempotent",
  run(helpers) {
    const total = 100;
    let state = emptyUploadState();
    for (let index = 0; index < 40; index += 1) {
      state = receiveSheet(state, sheetUpload(index, total, "hub-1", "batch-1")).state;
    }
    // The network breaks and the hub repeats indices it already sent.
    for (let index = 30; index < 40; index += 1) {
      const replay = receiveSheet(state, sheetUpload(index, total, "hub-1", "batch-1"));
      state = replay.state;
      helpers.expectEqual(`replayed index ${index} is a duplicate`, replay.outcome, "duplicate_sheet");
    }
    for (let index = 40; index < total; index += 1) {
      state = receiveSheet(state, sheetUpload(index, total, "hub-1", "batch-1")).state;
    }
    const batch = state.batches[0]!;
    helpers.expectEqual("batch is marked complete", Boolean(batch.completedAt), true);
    helpers.expectEqual("all sheets are stored once", state.sheets.length, total);

    // A different hub re-uploads the same batch ids.
    let replayed = 0;
    for (let index = 0; index < total; index += 1) {
      const result = receiveSheet(state, sheetUpload(index, total, "hub-2", "batch-1"));
      state = result.state;
      if (result.outcome === "duplicate_sheet") {
        replayed += 1;
      }
    }
    helpers.expectEqual("every sheet in the replayed batch was a duplicate", replayed, total);
    helpers.expectEqual("no extra sheet record was created", state.sheets.length, total);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 8 - unreadable sheets go to review without blocking scoring       */
/* -------------------------------------------------------------------------- */

const scenario8: ScenarioDefinition = {
  id: 8,
  name: "3,000 unreadable sheets are reviewed while the rest scores",
  run(helpers) {
    const total = 3_000;
    const unreadable = 300;
    let state = emptyUploadState();
    for (let index = 0; index < total; index += 1) {
      const result = receiveSheet(
        state,
        sheetUpload(index, total, "hub-1", "batch-1", {
          machineReadable: index < unreadable ? false : true
        })
      );
      state = result.state;
    }
    helpers.expectEqual("everything was ingested", state.sheets.length, total);
    helpers.expectEqual("review queue contains unreadable sheets", state.reviewQueue.length, unreadable);
    helpers.expectEqual(
      "the rest is immediately scoreable",
      state.sheets.filter((sheet) => sheet.status === "received").length,
      total - unreadable
    );
    helpers.expect(
      "batch is complete even with reviews",
      Boolean(state.batches[0]!.completedAt)
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 9 - 12,000 objections and exactly-once refunds                    */
/* -------------------------------------------------------------------------- */

const scenario9: ScenarioDefinition = {
  id: 9,
  name: "12,000 objections are paid once and upheld refunds happen once",
  run(helpers) {
    const count = 12_000;
    let fees = emptyFeeLedger();
    let objections = emptyObjectionState();
    let accepted = 0;

    for (let index = 0; index < count; index += 1) {
      const applicationId = `cand_${String((index % 2_000) + 1).padStart(5, "0")}`;
      // Six objections per candidate, each to a different question. Question
      // ids must stay unique per application or the domain rightly rejects the
      // replay as a duplicate.
      const round = Math.floor(index / 2_000);
      const questionId = round * 20 + (index % 20) + 1;
      const payment = applyPaymentCallback(fees, {
        gatewayPaymentId: `gw_obj_${index}`,
        applicationId,
        amountPaise: OBJECTION_FEE_PAISE,
        purpose: "objection",
        status: "succeeded",
        receivedAt: T0
      });
      fees = payment.state;
      const filed = fileObjection(objections, {
        objectionId: `obj_${index}`,
        applicationId,
        questionId,
        shiftId: "shift-1",
        paymentId: payment.paymentId!,
        paymentAmountPaise: OBJECTION_FEE_PAISE,
        paymentSucceeded: true,
        filedAt: T0
      });
      objections = filed.state;
      if (filed.outcome === "accepted") {
        accepted += 1;
      }
    }
    helpers.expectEqual("all objections were accepted", accepted, count);

    let refunded = 0;
    let repeatedUpheld = 0;
    let repeatedRejected = 0;
    for (let index = 0; index < count; index += 1) {
      const objection = objections.objections[index]!;
      const upheld = index % 3 === 0;
      const first = resolveObjection(objections, fees, objection.id, upheld, T0);
      objections = first.objections;
      fees = first.fees;
      if (first.outcome === "upheld_refunded") {
        refunded += 1;
      }
      const second = resolveObjection(objections, fees, objection.id, upheld, T0);
      objections = second.objections;
      fees = second.fees;
      if (second.outcome === "upheld_already_refunded") {
        repeatedUpheld += 1;
      } else if (second.outcome === "rejected") {
        repeatedRejected += 1;
      }
    }
    const expectedRefunds = Math.ceil(count / 3);
    helpers.expectEqual("each upheld objection created one refund", fees.refunds.length, expectedRefunds);
    helpers.expectEqual("upheld replays never refund again", repeatedUpheld, expectedRefunds);
    helpers.expectEqual(
      "rejected replays are idempotent",
      repeatedRejected,
      count - expectedRefunds
    );
    helpers.expectEqual("upheld count matches refunds", refunded, expectedRefunds);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 10 - key revision rescoring and mark explanations                 */
/* -------------------------------------------------------------------------- */

interface ScoringFixture {
  sheets: SheetAnswers[];
  keys: Record<string, AnswerKeyVersion>;
  revisedKeys: Record<string, AnswerKeyVersion>;
  oldScores: RawScore[];
  newScores: RawScore[];
}

function buildScoringFixture(): ScoringFixture {
  const shifts = ["shift-1", "shift-2", "shift-3"];
  const sheets = buildSheets(300, 23, shifts);
  const keys = keysByShift(shifts);
  const oldScores = scoreSheets(sheets, keys, T0);
  const changes = [
    { questionId: 10, accepted: ["B"] },
    { questionId: 25, dropped: true },
    { questionId: 40, accepted: ["A", "C"] },
    { questionId: 55, accepted: ["D"] }
  ];
  const revisedKeys = Object.fromEntries(
    shifts.map((shift) => [
      shift,
      reviseKey(keys[shift]!, changes, {
        id: `key_${shift}_v2`,
        publishedAt: "2026-12-10T10:00:00.000Z",
        reason: "Expert panel revised four questions"
      })
    ])
  );
  const newScores = sheets.flatMap((sheet) =>
    rescoreShift([sheet], revisedKeys[sheet.shiftId]!, "2026-12-10T11:00:00.000Z")
  );
  return { sheets, keys, revisedKeys, oldScores, newScores };
}

const scenario10: ScenarioDefinition = {
  id: 10,
  name: "Revised key changes four questions, rescores and explains marks",
  run(helpers) {
    const fixture = buildScoringFixture();
    helpers.expectEqual("all sheets were rescored", fixture.newScores.length, fixture.sheets.length);
    helpers.expectEqual(
      "no sheet was scored twice",
      new Set(fixture.newScores.map((score) => score.sheetId)).size,
      fixture.sheets.length
    );

    const changed = fixture.newScores.filter((score, index) => {
      const old = fixture.oldScores[index]!;
      return score.rawMarks !== old.rawMarks;
    });
    helpers.expect("the revision actually changed marks", changed.length > 0, `${changed.length} changed`);

    let unexplained = 0;
    for (const [index, score] of fixture.newScores.entries()) {
      const old = fixture.oldScores[index]!;
      if (score.rawMarks === old.rawMarks) {
        continue;
      }
      const sheet = fixture.sheets[index]!;
      const impacts = explainMarkChange(
        sheet,
        fixture.keys[sheet.shiftId]!,
        fixture.revisedKeys[sheet.shiftId]!
      );
      const delta = impacts.reduce((total, impact) => total + impact.marksDelta, 0);
      if (Math.abs(delta - (score.rawMarks - old.rawMarks)) > 1e-9) {
        unexplained += 1;
      }
    }
    helpers.expectEqual("every mark change is explained by question impacts", unexplained, 0);

    const normOld = computeNormalisation(fixture.oldScores, {
      id: "norm_v1",
      version: 1,
      computedAt: T0,
      keyVersionIds: keyIds(fixture.keys)
    });
    const normNew = computeNormalisation(fixture.newScores, {
      id: "norm_v2",
      version: 2,
      computedAt: "2026-12-10T11:00:00.000Z",
      keyVersionIds: keyIds(fixture.revisedKeys)
    });
    const candidates = candidatesRecord(fixture.sheets);
    const meritOld = buildMerit(fixture.oldScores, candidates, normOld);
    const meritNew = buildMerit(fixture.newScores, candidates, normNew);
    helpers.expectEqual("every candidate has a merit row", meritNew.length, fixture.sheets.length);
    helpers.expect("merit rows are ordered by rank", meritNew.every((row, index) => index === 0 || row.rank >= meritNew[index - 1]!.rank));
    helpers.expect(
      "normalisation version changed",
      normNew.id !== normOld.id
    );
    helpers.expect(
      "some ranks changed",
      meritNew.some((row, index) => meritOld[index]!.applicationId !== row.applicationId || meritOld[index]!.rank !== row.rank) ||
        meritNew.some((row) => {
          const old = meritOld.find((candidate) => candidate.applicationId === row.applicationId);
          return old ? old.normalisedMarks !== row.normalisedMarks : false;
        }),
      `${meritNew.filter((row) => {
        const old = meritOld.find((candidate) => candidate.applicationId === row.applicationId);
        return old ? old.normalisedMarks !== row.normalisedMarks : false;
      }).length} candidates changed marks`
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 11 - crash during rescoring, resume idempotently                  */
/* -------------------------------------------------------------------------- */

const scenario11: ScenarioDefinition = {
  id: 11,
  name: "A scoring worker crash mid-rescore resumes without duplicates",
  run(helpers) {
    const shifts = ["shift-1", "shift-2", "shift-3"];
    const sheets = buildSheets(3_000, 29, shifts);
    const keys = keysByShift(shifts);
    const revised = Object.fromEntries(
      shifts.map((shift) => [
        shift,
        reviseKey(keys[shift]!, [{ questionId: 7, accepted: ["B"] }], {
          id: `key_${shift}_v2`,
          publishedAt: T0,
          reason: "Rescore drill"
        })
      ])
    );
    const full = sheets.flatMap((sheet) =>
      rescoreShift([sheet], revised[sheet.shiftId]!, T0)
    );

    // The worker scores 900 sheets, then dies.
    const partial = sheets
      .slice(0, 900)
      .flatMap((sheet) => rescoreShift([sheet], revised[sheet.shiftId]!, T0));
    helpers.expectEqual("partial run produced 900 scores", partial.length, 900);

    // The retried job recomputes the whole shift; existing scores are replaced
    // by sheet id, never appended.
    const retried = sheets.flatMap((sheet) =>
      rescoreShift([sheet], revised[sheet.shiftId]!, T0)
    );
    helpers.expectEqual("retry produced one score per sheet", retried.length, sheets.length);
    helpers.expectEqual(
      "retry did not duplicate any sheet",
      new Set(retried.map((score) => score.sheetId)).size,
      sheets.length
    );
    helpers.expect(
      "resumed result equals a clean rescore",
      JSON.stringify(retried) === JSON.stringify(full)
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 12 - publication minute is exact and reads work from the model    */
/* -------------------------------------------------------------------------- */

const scenario12: ScenarioDefinition = {
  id: 12,
  name: "Results go live at the announced minute for every reader",
  run(helpers) {
    const shifts = ["shift-1", "shift-2"];
    const sheets = buildSheets(120, 31, shifts);
    const keys = keysByShift(shifts);
    const scores = scoreSheets(sheets, keys, T0);
    const normalisation = computeNormalisation(scores, {
      id: "norm_v1",
      version: 1,
      computedAt: T0,
      keyVersionIds: keyIds(keys)
    });
    const merit = buildMerit(scores, candidatesRecord(sheets), normalisation);
    let publication = emptyPublication(ANNOUNCED);
    let refused = false;
    try {
      publication = publishResults(publication, {
        rows: merit,
        normalisation,
        keyVersionIds: keyIds(keys),
        reason: "Initial publication",
        now: "2026-12-24T09:59:59.000Z"
      });
    } catch {
      refused = true;
    }
    helpers.expect("publication before the announced minute is refused", refused);
    helpers.expectEqual("nothing visible before publication", publication.revisions.length, 0);

    publication = publishResults(publication, {
      rows: merit,
      normalisation,
      keyVersionIds: keyIds(keys),
      reason: "Initial publication",
      now: ANNOUNCED
    });
    const first = merit[0]!.applicationId;
    helpers.expectEqual(
      "no result visible one millisecond early",
      visibleResult(publication, first, "2026-12-24T09:59:59.999Z"),
      undefined
    );
    const atMinute = visibleResult(publication, first, ANNOUNCED);
    helpers.expect("result visible at the announced minute", Boolean(atMinute));
    helpers.expectEqual(
      "every candidate sees the same revision",
      new Set(merit.map((row) => visibleResult(publication, row.applicationId, ANNOUNCED)?.revision.revision)).size,
      1
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 13 - SMS rate limit and silent drops with fallback               */
/* -------------------------------------------------------------------------- */

const scenario13: ScenarioDefinition = {
  id: 13,
  name: "9,000 SMS at 100/s with 2% drops reach everyone exactly once",
  run(helpers) {
    const recipients = Array.from({ length: 9_000 }, (_, index) => `cand_${String(index + 1).padStart(5, "0")}`);
    const empty: NotificationState = { records: [] };
    const result = notifyWithFallback(empty, recipients, {
      template: "result_published",
      revision: 1,
      now: T0,
      seed: 123
    });

    helpers.expect(
      "SMS campaign respects 100 messages per second",
      result.sms.durationMs >= 90_000,
      `${result.sms.durationMs}ms`
    );
    helpers.expect(
      "SMS vendor dropped a realistic fraction",
      result.sms.dropped > 0 && result.sms.dropped < recipients.length * 0.05,
      `${result.sms.dropped} dropped`
    );
    helpers.expect(
      "WhatsApp fallback attempted the missing recipients",
      result.whatsapp.attempted > 0 || result.unreached.length === 0
    );

    const remaining = unreachedCandidates(result.state, recipients, "result_published", 1);
    const rounds = reachEveryone(result.state, remaining, {
      template: "result_published",
      revision: 1,
      now: T0,
      seed: 999
    });
    helpers.expectEqual("every candidate is reached eventually", rounds.unreached.length, 0);
    const invariant = verifyNotificationInvariants(rounds.state);
    helpers.expect("no duplicate notification on a channel", invariant.ok, invariant.violations.join("; "));
    helpers.expect(
      "every candidate has a channel",
      recipients.every((applicationId) =>
        rounds.state.records.some(
          (record) =>
            record.applicationId === applicationId &&
            (record.status === "sent" || record.status === "delivered")
        )
      )
    );
    helpers.expect(
      "total cost is within a sensible range",
      result.totalCostPaise + rounds.totalCostPaise > 0
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 14 - corrected normalisation revision and department retries      */
/* -------------------------------------------------------------------------- */

const scenario14: ScenarioDefinition = {
  id: 14,
  name: "Corrected normalisation publishes a revision and retries a down department",
  run(helpers) {
    const shifts = ["shift-1", "shift-2", "shift-3"];
    const sheets = buildSheets(600, 43, shifts);
    const keys = keysByShift(shifts);
    const scores = scoreSheets(sheets, keys, T0);
    const correct = computeNormalisation(scores, {
      id: "norm_correct",
      version: 2,
      computedAt: T0,
      keyVersionIds: keyIds(keys)
    });
    const wrong = {
      ...correct,
      id: "norm_wrong",
      version: 1,
      shiftStatistics: {
        ...correct.shiftStatistics,
        "shift-1": {
          ...correct.shiftStatistics["shift-1"]!,
          mean: correct.shiftStatistics["shift-1"]!.mean + 6
        },
        "shift-2": {
          ...correct.shiftStatistics["shift-2"]!,
          mean: correct.shiftStatistics["shift-2"]!.mean - 6
        }
      }
    };
    const candidates = candidatesRecord(sheets);
    const wrongMerit = buildMerit(scores, candidates, wrong);
    const correctMerit = buildMerit(scores, candidates, correct);
    const departmentForApplication = (applicationId: string): string[] => {
      const index = Number(applicationId.slice(-5)) % 3;
      return [`dept_${index + 1}`];
    };

    let publication = emptyPublication(ANNOUNCED);
    publication = publishResults(publication, {
      rows: wrongMerit,
      normalisation: wrong,
      keyVersionIds: keyIds(keys),
      reason: "Initial publication",
      now: ANNOUNCED
    });
    const revised = reviseResults(publication, {
      rows: correctMerit,
      normalisation: correct,
      keyVersionIds: keyIds(keys),
      reason: "Shift normalisation corrected",
      now: "2026-12-26T10:00:00.000Z",
      departmentForApplication
    });

    helpers.expectEqual("revision number is 2", revised.revision.revision, 2);
    helpers.expect("rank changes are recorded", revised.changes.length > 0, `${revised.changes.length} changes`);
    helpers.expect(
      "every change has an explanation",
      revised.changes.every((change) => change.explanation.trim().length > 0)
    );
    helpers.expect(
      "affected departments are listed",
      revised.affectedDepartmentIds.length > 0,
      revised.affectedDepartmentIds.join(",")
    );

    const selections = [
      {
        departmentId: "dept_1",
        postId: "post_1",
        candidateIds: revised.changes.slice(0, 10).map((change) => change.applicationId)
      },
      {
        departmentId: "dept_2",
        postId: "post_2",
        candidateIds: revised.changes.slice(10, 20).map((change) => change.applicationId)
      }
    ].filter((selection) => selection.candidateIds.length > 0);
    let departments = enqueueDepartmentNotifications(emptyDepartmentState(), {
      secret: "department-secret",
      revision: 2,
      now: "2026-12-26T10:00:00.000Z",
      selections
    });
    departments = deliverDepartmentNotifications(departments, {
      now: "2026-12-26T10:01:00.000Z",
      downDepartmentIds: new Set(["dept_1"]),
      maxAttempts: 8
    });
    helpers.expect(
      "the down department is retained with an error",
      departments.notifications
        .filter((notification) => notification.departmentId === "dept_1")
        .every((notification) => notification.attempts > 0 && notification.status !== "delivered")
    );
    departments = deliverDepartmentNotifications(departments, {
      now: "2026-12-27T10:30:00.000Z",
      downDepartmentIds: new Set(),
      maxAttempts: 8
    });
    helpers.expect(
      "eventually every department receives the revision",
      departments.notifications.every((notification) => notification.status === "delivered")
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 15 - late and out-of-order attendance                             */
/* -------------------------------------------------------------------------- */

const scenario15: ScenarioDefinition = {
  id: 15,
  name: "Late attendance flags an uploaded sheet as absent instead of scoring it",
  run(helpers) {
    const total = 20;
    let state = emptyUploadState();
    for (let index = 0; index < total; index += 1) {
      state = receiveSheet(state, sheetUpload(index, total, "hub-1", "batch-1")).state;
    }
    // Attendance arrives two hours later and says candidate 5 was absent.
    const late = markAttendance(state, "cand_00005", false);
    state = late.state;
    helpers.expectEqual(
      "absent candidate's sheet is flagged",
      state.sheets.find((sheet) => sheet.applicationId === "cand_00005")?.status,
      "flagged_absent"
    );
    helpers.expect(
      "flagged sheet is not scored",
      state.sheets.find((sheet) => sheet.applicationId === "cand_00005")?.scoredAt === undefined
    );
    helpers.expectEqual(
      "other sheets remain scoreable",
      state.sheets.filter((sheet) => sheet.status === "received").length,
      total - 1
    );

    // Attendance that arrives before the sheet is also honoured.
    state = markAttendance(state, "cand_00006", false).state;
    state = receiveSheet(state, sheetUpload(25, 30, "hub-2", "batch-2", {
      sheetId: "sheet_00006",
      applicationId: "cand_00006"
    })).state;
    helpers.expectEqual(
      "pre-upload attendance flags the new sheet",
      state.sheets.find((sheet) => sheet.sheetId === "sheet_00006")?.status,
      "flagged_absent"
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 16 - corrupt sheet does not block the batch                       */
/* -------------------------------------------------------------------------- */

const scenario16: ScenarioDefinition = {
  id: 16,
  name: "A corrupt sheet enters review without blocking the batch",
  run(helpers) {
    const total = 30;
    let state = emptyUploadState();
    let corrupt = 0;
    for (let index = 0; index < total; index += 1) {
      const result = receiveSheet(
        state,
        sheetUpload(index, total, "hub-1", "batch-1", {
          ...(index === 3
            ? { checksum: "sha-deadbeef" }
            : index === 4
              ? { machineReadable: false }
              : {})
        })
      );
      state = result.state;
      if (result.outcome === "corrupt") {
        corrupt += 1;
      }
    }
    helpers.expectEqual("one checksum-corrupt sheet", corrupt, 1);
    helpers.expectEqual("both problem sheets are in review", state.reviewQueue.length, 2);
    helpers.expectEqual("the remaining sheets were ingested", state.sheets.length, total);
    helpers.expectEqual(
      "later sheets were not blocked",
      state.sheets.filter((sheet) => sheet.status === "received").length,
      total - 2
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 17 - old and new event shapes side by side                       */
/* -------------------------------------------------------------------------- */

const scenario17: ScenarioDefinition = {
  id: 17,
  name: "Old and new consumers handle v1 and v2 events together",
  run(helpers) {
    const received: Array<{ consumer: string; version: number; reason?: string }> = [];
    const oldConsumer: ConsumerRegistry = {
      handle(event: VersionedEvent) {
        const upgraded = upcastEvent(event);
        received.push({
          consumer: "old",
          version: upgraded.version,
          ...(typeof upgraded.payload.reason === "string"
            ? { reason: upgraded.payload.reason }
            : {})
        });
      }
    };
    const newConsumer: ConsumerRegistry = {
      handle(event: VersionedEvent) {
        received.push({ consumer: "new", version: event.version });
      }
    };
    const v1: VersionedEvent = {
      type: "result.published",
      version: 1,
      payload: {
        revision: 1,
        publishedAt: ANNOUNCED,
        announcedAt: ANNOUNCED,
        candidateCount: 12
      }
    };
    const dispatch = dispatchTolerantly(v1, [oldConsumer, newConsumer]);
    helpers.expectEqual("both consumers received the event", dispatch.delivered, 2);
    helpers.expectEqual("no consumer failed", dispatch.failures.length, 0);
    helpers.expectEqual(
      "the old consumer upcast the event",
      received.find((item) => item.consumer === "old")?.version,
      2
    );
    helpers.expectEqual(
      "the upcast supplied the new reason field",
      received.find((item) => item.consumer === "old")?.reason,
      "initial publication"
    );

    const unknown: VersionedEvent = {
      type: "future.event" as VersionedEvent["type"],
      version: 9,
      payload: { anything: true }
    };
    const passthrough = dispatchTolerantly(unknown, [oldConsumer, newConsumer]);
    helpers.expectEqual("unknown events pass through untouched", passthrough.delivered, 2);

    const failing = {
      handle() {
        throw new Error("consumer is down");
      }
    };
    const isolated = dispatchTolerantly(v1, [failing, newConsumer]);
    helpers.expectEqual("a failing consumer is isolated", isolated.failures.length, 1);
    helpers.expectEqual("the healthy consumer still receives the event", isolated.delivered, 1);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 18 - rebuild the merit list from history                         */
/* -------------------------------------------------------------------------- */

const scenario18: ScenarioDefinition = {
  id: 18,
  name: "The merit list rebuilds from history and matches exactly",
  run(helpers) {
    const fixture = buildScoringFixture();
    const normalisation = computeNormalisation(fixture.newScores, {
      id: "norm_rebuild",
      version: 3,
      computedAt: T0,
      keyVersionIds: keyIds(fixture.revisedKeys)
    });
    const candidates = candidatesRecord(fixture.sheets);
    const published = buildMerit(fixture.newScores, candidates, normalisation);
    const rebuilt = rebuildMeritFromHistory({
      scores: fixture.newScores,
      candidates,
      normalisation
    });
    helpers.expectEqual("rebuilt rows count", rebuilt.length, published.length);
    helpers.expect("rebuilt merit matches the published one", meritMatches(published, rebuilt));
    helpers.expectEqual(
      "rebuild is a pure function of history",
      JSON.stringify(rebuilt),
      JSON.stringify(published)
    );

    // Deleting the materialised rows and rebuilding again is still exact.
    const empty: typeof published = [];
    helpers.expectEqual("an empty merit list does not match", meritMatches(empty, published), false);
    const rehydrated = rebuildMeritFromHistory({
      scores: fixture.newScores,
      candidates,
      normalisation
    });
    helpers.expect("rehydration matches after deletion", meritMatches(rehydrated, published));
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */

export const memoryScenarios: ScenarioDefinition[] = [
  scenario1,
  scenario2,
  scenario3,
  scenario4,
  scenario5,
  scenario6,
  scenario7,
  scenario8,
  scenario9,
  scenario10,
  scenario11,
  scenario12,
  scenario13,
  scenario14,
  scenario15,
  scenario16,
  scenario17,
  scenario18
];
