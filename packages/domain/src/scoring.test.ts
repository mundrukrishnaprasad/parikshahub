import { describe, expect, it } from "vitest";
import {
  buildMerit,
  computeNormalisation,
  emptyPublication,
  explainMarkChange,
  meritMatches,
  normalisedMarks,
  publicationBlockers,
  publishResults,
  rebuildMeritFromHistory,
  rescoreShift,
  reviseKey,
  reviseResults,
  scoreSheet,
  scoreSheets,
  visibleResult,
  type AnswerKeyVersion,
  type CandidateInfo,
  type NormalisationVersion,
  type RawScore,
  type SheetAnswers
} from "../src/scoring.js";
import {
  deliverDepartmentNotifications,
  emptyDepartmentState,
  enqueueDepartmentNotifications,
  verifyDepartmentSignature
} from "../src/notifications.js";
import { checkResultInvariants } from "../src/invariants.js";

const CANDIDATES: Record<string, CandidateInfo> = {};
for (let index = 0; index < 400; index += 1) {
  CANDIDATES[`app_${index}`] = {
    applicationId: `app_${index}`,
    dateOfBirth: `199${index % 10}-0${(index % 9) + 1}-15`
  };
}

function makeKey(
  shiftId: string,
  overrides: Array<{ questionId: number; accepted?: string[]; dropped?: boolean }> = []
): AnswerKeyVersion {
  return {
    id: `key_${shiftId}_v1`,
    shiftId,
    version: 1,
    status: "final",
    publishedAt: "2026-12-05T10:00:00.000Z",
    questions: Array.from({ length: 10 }, (_, index) => {
      const questionId = index + 1;
      const override = overrides.find((item) => item.questionId === questionId);
      return {
        questionId,
        accepted: override?.accepted ?? ["A"],
        ...(override?.dropped !== undefined ? { dropped: override.dropped } : {})
      };
    })
  };
}

function makeSheet(
  index: number,
  answers: Record<number, string | null>,
  shiftId = "shift-1"
): SheetAnswers {
  return {
    sheetId: `sheet_${index}`,
    applicationId: `app_${index}`,
    shiftId,
    imageKey: `sheets/sheet_${index}.png`,
    answers
  };
}

describe("scoring rules", () => {
  it("applies +1, -0.25 and 0, accepts multiple correct answers and gives everyone a dropped mark", () => {
    const key = makeKey("shift-1", [
      { questionId: 1, accepted: ["A", "B"] },
      { questionId: 2, dropped: true }
    ]);
    const sheet = makeSheet(1, {
      1: "B",
      2: "Z",
      3: "A",
      4: "A",
      5: "A",
      6: "A",
      7: "A",
      8: "B",
      9: "B",
      10: null
    });
    const score = scoreSheet(sheet, key, "2026-12-05T11:00:00.000Z");
    expect(score.correct).toBe(7);
    expect(score.wrong).toBe(2);
    expect(score.blank).toBe(1);
    expect(score.dropped).toBe(1);
    expect(score.rawMarks).toBe(6.5);
  });

  it("normalises with the stated formula and rounds to two decimals", () => {
    const scores: RawScore[] = [
      {
        sheetId: "s1",
        applicationId: "a1",
        shiftId: "shift-1",
        correct: 0,
        wrong: 0,
        blank: 0,
        dropped: 0,
        rawMarks: 60,
        keyVersionId: "k1",
        sheetImageKey: "img1",
        scoredAt: "2026-12-05T11:00:00.000Z"
      },
      {
        sheetId: "s2",
        applicationId: "a2",
        shiftId: "shift-2",
        correct: 0,
        wrong: 0,
        blank: 0,
        dropped: 0,
        rawMarks: 40,
        keyVersionId: "k2",
        sheetImageKey: "img2",
        scoredAt: "2026-12-05T11:00:00.000Z"
      }
    ];
    const normalisation = computeNormalisation(scores, {
      id: "norm_1",
      version: 1,
      computedAt: "2026-12-05T12:00:00.000Z",
      keyVersionIds: { "shift-1": "k1", "shift-2": "k2" }
    });
    expect(normalisation.overallMean).toBe(50);
    expect(normalisation.overallStandardDeviation).toBe(10);
    expect(normalisation.shiftStatistics["shift-1"]?.mean).toBe(60);
    expect(normalisedMarks(scores[0]!, normalisation)).toBe(50);
    expect(normalisedMarks(scores[1]!, normalisation)).toBe(50);
  });

  it("breaks ties by fewer wrong answers and then earlier date of birth", () => {
    const normalisation: NormalisationVersion = {
      id: "norm",
      version: 1,
      shiftStatistics: {
        "shift-1": { shiftId: "shift-1", count: 3, mean: 0, standardDeviation: 1 }
      },
      overallMean: 50,
      overallStandardDeviation: 10,
      computedAt: "2026-12-05T12:00:00.000Z",
      keyVersionIds: { "shift-1": "k1" }
    };
    const scores: RawScore[] = [
      {
        sheetId: "s1",
        applicationId: "app_1",
        shiftId: "shift-1",
        correct: 0,
        wrong: 2,
        blank: 0,
        dropped: 0,
        rawMarks: 0,
        keyVersionId: "k1",
        sheetImageKey: "img1",
        scoredAt: "2026-12-05T11:00:00.000Z"
      },
      {
        sheetId: "s2",
        applicationId: "app_2",
        shiftId: "shift-1",
        correct: 0,
        wrong: 1,
        blank: 0,
        dropped: 0,
        rawMarks: 0,
        keyVersionId: "k1",
        sheetImageKey: "img2",
        scoredAt: "2026-12-05T11:00:00.000Z"
      },
      {
        sheetId: "s3",
        applicationId: "app_3",
        shiftId: "shift-1",
        correct: 0,
        wrong: 1,
        blank: 0,
        dropped: 0,
        rawMarks: 0,
        keyVersionId: "k1",
        sheetImageKey: "img3",
        scoredAt: "2026-12-05T11:00:00.000Z"
      }
    ];
    const candidates: Record<string, CandidateInfo> = {
      app_1: { applicationId: "app_1", dateOfBirth: "1990-01-01" },
      app_2: { applicationId: "app_2", dateOfBirth: "1992-01-01" },
      app_3: { applicationId: "app_3", dateOfBirth: "1991-01-01" }
    };
    const merit = buildMerit(scores, candidates, normalisation);
    expect(merit.map((row) => row.applicationId)).toEqual(["app_3", "app_2", "app_1"]);
  });
});

describe("scenario 10: revised key re-scores affected sheets and explains changes", () => {
  it("recomputes marks and produces a per-question explanation", () => {
    const provisional = makeKey("shift-1");
    const sheets = Array.from({ length: 100 }, (_, index) =>
      makeSheet(index, Object.fromEntries(Array.from({ length: 10 }, (_, q) => [q + 1, "A"])))
    );
    const before = scoreSheets(sheets, { "shift-1": provisional }, "2026-12-05T11:00:00.000Z");
    const revised = reviseKey(
      provisional,
      [
        { questionId: 1, accepted: ["B"] },
        { questionId: 2, accepted: ["C"] },
        { questionId: 3, dropped: true },
        { questionId: 4, accepted: ["B"] }
      ],
      {
        id: "key_shift-1_v2",
        publishedAt: "2026-12-06T09:00:00.000Z",
        reason: "Expert panel changed three answers and dropped question 3"
      }
    );
    const after = rescoreShift(sheets, revised, "2026-12-06T09:05:00.000Z");
    expect(after).toHaveLength(100);
    expect(after[0]!.rawMarks).toBe(before[0]!.rawMarks - 3.75);
    expect(after[0]!.keyVersionId).toBe("key_shift-1_v2");

    const impacts = explainMarkChange(sheets[0]!, provisional, revised);
    expect(impacts.map((impact) => impact.questionId).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4
    ]);
    const dropped = impacts.find((impact) => impact.questionId === 3);
    expect(dropped?.dropped).toBe(true);
    expect(dropped?.newOutcome).toBe("dropped");
  });
});

describe("scenario 11: a crashed re-scoring worker resumes", () => {
  it("scores every sheet exactly once across a restart", () => {
    const key = makeKey("shift-1");
    const sheets = Array.from({ length: 300 }, (_, index) =>
      makeSheet(index, { 1: "A", 2: "B", 3: "A" })
    );
    const scored: RawScore[] = [];
    const checkpoint = { index: 0 };
    function runUntilKilled(limit: number): void {
      while (checkpoint.index < limit) {
        const end = Math.min(limit, checkpoint.index + 25);
        const batch = sheets.slice(checkpoint.index, end);
        scored.push(...scoreSheets(batch, { "shift-1": key }, "2026-12-06T09:00:00.000Z"));
        checkpoint.index = end;
      }
    }
    runUntilKilled(120);
    expect(scored).toHaveLength(120);
    runUntilKilled(300);
    expect(scored).toHaveLength(300);
    expect(new Set(scored.map((score) => score.sheetId)).size).toBe(300);
  });
});

describe("scenario 12: publication minute and read model", () => {
  it("refuses early publication and only exposes results at the announced minute", () => {
    const announcedAt = "2026-12-10T10:00:00.000Z";
    let state = emptyPublication(announcedAt);
    const key = makeKey("shift-1");
    const scores = scoreSheets(
      [makeSheet(0, { 1: "A" })],
      { "shift-1": key },
      "2026-12-09T10:00:00.000Z"
    );
    const normalisation = computeNormalisation(scores, {
      id: "norm_1",
      version: 1,
      computedAt: "2026-12-09T10:00:00.000Z",
      keyVersionIds: { "shift-1": key.id }
    });
    const rows = buildMerit(scores, CANDIDATES, normalisation);

    expect(() =>
      publishResults(state, {
        rows,
        normalisation,
        keyVersionIds: { "shift-1": key.id },
        reason: "initial",
        now: "2026-12-10T09:59:59.000Z"
      })
    ).toThrow(/announced minute/);

    state = publishResults(state, {
      rows,
      normalisation,
      keyVersionIds: { "shift-1": key.id },
      reason: "initial",
      now: announcedAt
    });
    expect(visibleResult(state, "app_0", "2026-12-10T09:59:59.000Z")).toBeUndefined();
    const readModel = JSON.parse(JSON.stringify(state)) as typeof state;
    expect(visibleResult(readModel, "app_0", announcedAt)?.row.normalisedMarks).toBe(
      rows[0]!.normalisedMarks
    );
    expect(checkResultInvariants(state, { now: announcedAt }).ok).toBe(true);
  });

  it("blocks publication while sheets are unscored or in review", () => {
    const blockers = publicationBlockers({
      expectedSheetCount: 10,
      scoredSheets: [],
      finalKeys: { "shift-1": { ...makeKey("shift-1"), status: "revised" } },
      reviewQueue: ["sheet_9"],
      incompleteBatches: ["hub/batch"]
    });
    expect(blockers.map((blocker) => blocker.reason).sort()).toEqual([
      "incomplete_upload_batch",
      "missing_final_key",
      "unresolved_review",
      "unscored_sheets"
    ]);
  });
});

describe("scenario 14: corrected normalisation is a new visible revision", () => {
  it("changes ranks, notifies departments, and survives a day-long outage", () => {
    const key = makeKey("shift-1");
    const sheets = Array.from({ length: 20 }, (_, index) =>
      makeSheet(index, { 1: "A", 2: index % 2 === 0 ? "A" : "B" }, "shift-1")
    );
    const scores = scoreSheets(sheets, { "shift-1": key }, "2026-12-06T09:00:00.000Z");
    const wrongNormalisation: NormalisationVersion = {
      id: "norm_wrong",
      version: 1,
      shiftStatistics: {
        "shift-1": { shiftId: "shift-1", count: 20, mean: 0, standardDeviation: 1 }
      },
      overallMean: 50,
      overallStandardDeviation: 10,
      computedAt: "2026-12-06T10:00:00.000Z",
      keyVersionIds: { "shift-1": key.id }
    };
    const wrongRows = buildMerit(scores, CANDIDATES, wrongNormalisation);
    let publication = emptyPublication("2026-12-10T10:00:00.000Z");
    publication = publishResults(publication, {
      rows: wrongRows,
      normalisation: wrongNormalisation,
      keyVersionIds: { "shift-1": key.id },
      reason: "initial",
      now: "2026-12-10T10:00:00.000Z"
    });

    const corrected = computeNormalisation(scores, {
      id: "norm_corrected",
      version: 2,
      computedAt: "2026-12-11T10:00:00.000Z",
      keyVersionIds: { "shift-1": key.id },
      reason: "Shift standard deviation was computed from the wrong population"
    });
    const correctedRows = buildMerit(scores, CANDIDATES, corrected);
    const revision = reviseResults(publication, {
      rows: correctedRows,
      normalisation: corrected,
      keyVersionIds: { "shift-1": key.id },
      reason: "Corrected shift normalisation",
      now: "2026-12-11T10:00:00.000Z",
      departmentForApplication: () => ["dept_1", "dept_2"]
    });
    publication = revision.state;
    expect(revision.revision.revision).toBe(2);
    expect(revision.changes.length).toBeGreaterThan(0);
    expect(revision.affectedDepartmentIds).toEqual(["dept_1", "dept_2"]);

    const departmentState = enqueueDepartmentNotifications(emptyDepartmentState(), {
      secret: "dept-secret",
      revision: 2,
      now: "2026-12-11T10:00:00.000Z",
      selections: [
        { departmentId: "dept_1", postId: "post_1", candidateIds: ["app_0"] },
        { departmentId: "dept_2", postId: "post_2", candidateIds: ["app_1"] }
      ]
    });
    for (const notification of departmentState.notifications) {
      expect(
        verifyDepartmentSignature("dept-secret", notification.payload, notification.signature)
      ).toBe(true);
    }
    const down = deliverDepartmentNotifications(departmentState, {
      now: "2026-12-11T10:00:00.000Z",
      downDepartmentIds: new Set(["dept_1"]),
      maxAttempts: 20
    });
    expect(
      down.notifications.find((notification) => notification.departmentId === "dept_1")
        ?.status
    ).toBe("pending");
    expect(
      down.notifications.find((notification) => notification.departmentId === "dept_2")
        ?.status
    ).toBe("delivered");

    const afterDay = deliverDepartmentNotifications(down, {
      now: "2026-12-12T10:00:00.000Z",
      downDepartmentIds: new Set(["dept_1"]),
      maxAttempts: 20
    });
    expect(
      afterDay.notifications.find((notification) => notification.departmentId === "dept_1")
        ?.status
    ).toBe("pending");

    const recovered = deliverDepartmentNotifications(afterDay, {
      now: "2026-12-12T11:00:00.000Z",
      downDepartmentIds: new Set(),
      maxAttempts: 20
    });
    expect(
      recovered.notifications.find((notification) => notification.departmentId === "dept_1")
        ?.status
    ).toBe("delivered");
    expect(checkResultInvariants(publication, { now: "2026-12-12T11:00:00.000Z" }).ok).toBe(
      true
    );
  });
});

describe("scenario 18: merit list rebuilds from history", () => {
  it("matches the published list exactly", () => {
    const key = makeKey("shift-1");
    const sheets = Array.from({ length: 50 }, (_, index) =>
      makeSheet(index, { 1: index % 3 === 0 ? "B" : "A", 2: "A" })
    );
    const scores = scoreSheets(sheets, { "shift-1": key }, "2026-12-06T09:00:00.000Z");
    const normalisation = computeNormalisation(scores, {
      id: "norm_1",
      version: 1,
      computedAt: "2026-12-06T10:00:00.000Z",
      keyVersionIds: { "shift-1": key.id }
    });
    const published = buildMerit(scores, CANDIDATES, normalisation);
    const rebuilt = rebuildMeritFromHistory({
      scores,
      candidates: CANDIDATES,
      normalisation
    });
    expect(meritMatches(published, rebuilt)).toBe(true);
    expect(published.every((row) => row.sheetId && row.keyVersionId && row.normalisationVersionId)).toBe(
      true
    );
  });
});
