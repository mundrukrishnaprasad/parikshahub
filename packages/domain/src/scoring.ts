/**
 * Answer-key versioning, scoring, normalisation and merit.
 *
 * Marks are derived data. Every mark stores the sheet image key, the answer-key
 * version and the normalisation version that produced it, so any published
 * number can be traced back to its inputs.
 *
 * Publication is a revision. A correction is a new numbered revision with a
 * reason; the old revision remains visible as history and is never edited.
 */

import { round2, standardDeviation } from "./types.js";

export interface QuestionKey {
  questionId: number;
  /** Any of these answers is accepted. A dropped question is handled separately. */
  accepted: string[];
  dropped?: boolean;
}

export type KeyStatus = "provisional" | "revised" | "final";

export interface AnswerKeyVersion {
  id: string;
  shiftId: string;
  version: number;
  status: KeyStatus;
  questions: QuestionKey[];
  publishedAt: string;
  reason?: string;
}

export interface SheetAnswers {
  sheetId: string;
  applicationId: string;
  shiftId: string;
  imageKey: string;
  answers: Record<number, string | null>;
}

export interface RawScore {
  sheetId: string;
  applicationId: string;
  shiftId: string;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
  rawMarks: number;
  keyVersionId: string;
  sheetImageKey: string;
  scoredAt: string;
}

export interface ShiftStatistics {
  shiftId: string;
  count: number;
  mean: number;
  standardDeviation: number;
}

export interface NormalisationVersion {
  id: string;
  version: number;
  shiftStatistics: Record<string, ShiftStatistics>;
  overallMean: number;
  overallStandardDeviation: number;
  computedAt: string;
  keyVersionIds: Record<string, string>;
  reason?: string;
}

export interface CandidateInfo {
  applicationId: string;
  dateOfBirth: string;
  name?: string;
}

export interface MeritRow {
  applicationId: string;
  sheetId: string;
  rank: number;
  normalisedMarks: number;
  rawMarks: number;
  wrong: number;
  dateOfBirth: string;
  shiftId: string;
  keyVersionId: string;
  normalisationVersionId: string;
}

export interface ResultRevision {
  revision: number;
  reason: string;
  publishedAt: string;
  announcedAt: string;
  rows: MeritRow[];
  normalisationVersionId: string;
  keyVersionIds: Record<string, string>;
}

export interface PublicationState {
  announcedAt: string;
  visibleFrom: string;
  revisions: ResultRevision[];
  currentRevision: number;
}

export function scoreSheet(
  sheet: SheetAnswers,
  key: AnswerKeyVersion,
  scoredAt: string
): RawScore {
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  let dropped = 0;

  for (const question of key.questions) {
    if (question.dropped) {
      dropped += 1;
      correct += 1;
      continue;
    }
    const answer = sheet.answers[question.questionId];
    if (answer === null || answer === undefined || answer === "") {
      blank += 1;
      continue;
    }
    if (question.accepted.includes(answer)) {
      correct += 1;
    } else {
      wrong += 1;
    }
  }

  return {
    sheetId: sheet.sheetId,
    applicationId: sheet.applicationId,
    shiftId: sheet.shiftId,
    correct,
    wrong,
    blank,
    dropped,
    rawMarks: round2(correct - wrong * 0.25),
    keyVersionId: key.id,
    sheetImageKey: sheet.imageKey,
    scoredAt
  };
}

export function scoreSheets(
  sheets: readonly SheetAnswers[],
  keysByShift: Readonly<Record<string, AnswerKeyVersion>>,
  scoredAt: string
): RawScore[] {
  return sheets.map((sheet) => {
    const key = keysByShift[sheet.shiftId];
    if (!key) {
      throw new Error(`No answer key for shift ${sheet.shiftId}`);
    }
    return scoreSheet(sheet, key, scoredAt);
  });
}

export function computeNormalisation(
  scores: readonly RawScore[],
  options: {
    id: string;
    version: number;
    computedAt: string;
    keyVersionIds: Record<string, string>;
    reason?: string;
  }
): NormalisationVersion {
  const byShift = new Map<string, number[]>();
  for (const score of scores) {
    const list = byShift.get(score.shiftId) ?? [];
    list.push(score.rawMarks);
    byShift.set(score.shiftId, list);
  }

  const shiftStatistics: Record<string, ShiftStatistics> = {};
  for (const [shiftId, values] of byShift) {
    shiftStatistics[shiftId] = {
      shiftId,
      count: values.length,
      mean: round2(values.reduce((total, value) => total + value, 0) / values.length),
      standardDeviation: round2(standardDeviation(values))
    };
  }

  const allValues = scores.map((score) => score.rawMarks);
  return {
    id: options.id,
    version: options.version,
    shiftStatistics,
    overallMean: allValues.length
      ? round2(allValues.reduce((total, value) => total + value, 0) / allValues.length)
      : 0,
    overallStandardDeviation: round2(standardDeviation(allValues)),
    computedAt: options.computedAt,
    keyVersionIds: options.keyVersionIds,
    ...(options.reason ? { reason: options.reason } : {})
  };
}

export function normalisedMarks(
  score: RawScore,
  normalisation: NormalisationVersion
): number {
  const stats = normalisation.shiftStatistics[score.shiftId];
  if (!stats || stats.standardDeviation === 0) {
    return round2(normalisation.overallMean);
  }
  const z = (score.rawMarks - stats.mean) / stats.standardDeviation;
  return round2(z * normalisation.overallStandardDeviation + normalisation.overallMean);
}

export function buildMerit(
  scores: readonly RawScore[],
  candidates: Readonly<Record<string, CandidateInfo>>,
  normalisation: NormalisationVersion
): MeritRow[] {
  const rows = scores
    .map((score) => {
      const candidate = candidates[score.applicationId];
      if (!candidate) {
        throw new Error(`Missing candidate ${score.applicationId}`);
      }
      return {
        applicationId: score.applicationId,
        sheetId: score.sheetId,
        rank: 0,
        normalisedMarks: normalisedMarks(score, normalisation),
        rawMarks: score.rawMarks,
        wrong: score.wrong,
        dateOfBirth: candidate.dateOfBirth,
        shiftId: score.shiftId,
        keyVersionId: score.keyVersionId,
        normalisationVersionId: normalisation.id
      };
    })
    .sort((a, b) => {
      if (a.normalisedMarks !== b.normalisedMarks) {
        return b.normalisedMarks - a.normalisedMarks;
      }
      if (a.wrong !== b.wrong) {
        return a.wrong - b.wrong;
      }
      if (a.dateOfBirth !== b.dateOfBirth) {
        return a.dateOfBirth < b.dateOfBirth ? -1 : 1;
      }
      return a.applicationId < b.applicationId ? -1 : a.applicationId > b.applicationId ? 1 : 0;
    });

  return rows.map((row, index) => ({ ...row, rank: index + 1 }));
}

export interface PublicationBlocker {
  reason:
    | "unscored_sheets"
    | "unresolved_review"
    | "incomplete_upload_batch"
    | "missing_final_key";
  detail: string;
}

export function publicationBlockers(input: {
  expectedSheetCount: number;
  scoredSheets: readonly RawScore[];
  finalKeys: Readonly<Record<string, AnswerKeyVersion>>;
  reviewQueue: readonly string[];
  incompleteBatches?: readonly string[];
}): PublicationBlocker[] {
  const blockers: PublicationBlocker[] = [];
  if (input.scoredSheets.length !== input.expectedSheetCount) {
    blockers.push({
      reason: "unscored_sheets",
      detail: `${input.expectedSheetCount - input.scoredSheets.length} sheets are not scored`
    });
  }
  if (input.reviewQueue.length > 0) {
    blockers.push({
      reason: "unresolved_review",
      detail: `${input.reviewQueue.length} sheets are still in human review`
    });
  }
  for (const [shiftId, key] of Object.entries(input.finalKeys)) {
    if (key.status !== "final") {
      blockers.push({
        reason: "missing_final_key",
        detail: `shift ${shiftId} key version ${key.id} is ${key.status}`
      });
    }
  }
  for (const batch of input.incompleteBatches ?? []) {
    blockers.push({
      reason: "incomplete_upload_batch",
      detail: `batch ${batch} has missing chunks`
    });
  }
  return blockers;
}

export function emptyPublication(announcedAt: string): PublicationState {
  return {
    announcedAt,
    visibleFrom: announcedAt,
    revisions: [],
    currentRevision: 0
  };
}

export function publishResults(
  state: PublicationState,
  input: {
    rows: MeritRow[];
    normalisation: NormalisationVersion;
    keyVersionIds: Record<string, string>;
    reason: string;
    now: string;
  }
): PublicationState {
  if (input.now < state.announcedAt) {
    throw new Error(
      `Results cannot be published before the announced minute ${state.announcedAt}`
    );
  }
  const revision: ResultRevision = {
    revision: state.currentRevision + 1,
    reason: input.reason,
    publishedAt: input.now,
    announcedAt: state.announcedAt,
    rows: input.rows,
    normalisationVersionId: input.normalisation.id,
    keyVersionIds: input.keyVersionIds
  };
  return {
    ...state,
    revisions: [...state.revisions, revision],
    currentRevision: revision.revision
  };
}

export function visibleResult(
  state: PublicationState,
  applicationId: string,
  now: string
): { revision: ResultRevision; row: MeritRow } | undefined {
  if (now < state.visibleFrom) {
    return undefined;
  }
  const revision = state.revisions.find((item) => item.revision === state.currentRevision);
  if (!revision) {
    return undefined;
  }
  const row = revision.rows.find((item) => item.applicationId === applicationId);
  return row ? { revision, row } : undefined;
}

export interface ResultChange {
  applicationId: string;
  previousRank: number;
  newRank: number;
  previousMarks: number;
  newMarks: number;
  explanation: string;
}

export function reviseResults(
  state: PublicationState,
  input: {
    rows: MeritRow[];
    normalisation: NormalisationVersion;
    keyVersionIds: Record<string, string>;
    reason: string;
    now: string;
    departmentForApplication: (applicationId: string) => string[];
  }
): {
  state: PublicationState;
  revision: ResultRevision;
  changes: ResultChange[];
  affectedDepartmentIds: string[];
} {
  if (!input.reason.trim()) {
    throw new Error("A result revision requires a reason");
  }
  const previous = state.revisions.find(
    (item) => item.revision === state.currentRevision
  );
  const revision: ResultRevision = {
    revision: state.currentRevision + 1,
    reason: input.reason,
    publishedAt: input.now,
    announcedAt: state.announcedAt,
    rows: input.rows,
    normalisationVersionId: input.normalisation.id,
    keyVersionIds: input.keyVersionIds
  };

  const changes: ResultChange[] = [];
  const affectedDepartments = new Set<string>();
  if (previous) {
    const previousById = new Map(
      previous.rows.map((row) => [row.applicationId, row])
    );
    for (const row of input.rows) {
      const old = previousById.get(row.applicationId);
      if (!old) {
        changes.push({
          applicationId: row.applicationId,
          previousRank: 0,
          newRank: row.rank,
          previousMarks: 0,
          newMarks: row.normalisedMarks,
          explanation: "Candidate was added in this revision"
        });
        for (const department of input.departmentForApplication(row.applicationId)) {
          affectedDepartments.add(department);
        }
        continue;
      }
      if (
        old.rank !== row.rank ||
        old.normalisedMarks !== row.normalisedMarks
      ) {
        changes.push({
          applicationId: row.applicationId,
          previousRank: old.rank,
          newRank: row.rank,
          previousMarks: old.normalisedMarks,
          newMarks: row.normalisedMarks,
          explanation: input.reason
        });
        for (const department of input.departmentForApplication(row.applicationId)) {
          affectedDepartments.add(department);
        }
      }
    }
  }

  return {
    state: {
      ...state,
      revisions: [...state.revisions, revision],
      currentRevision: revision.revision
    },
    revision,
    changes,
    affectedDepartmentIds: [...affectedDepartments].sort()
  };
}

export interface QuestionImpact {
  questionId: number;
  oldAccepted: string[];
  newAccepted: string[];
  dropped: boolean;
  candidateAnswer: string | null;
  oldOutcome: "correct" | "wrong" | "blank" | "dropped";
  newOutcome: "correct" | "wrong" | "blank" | "dropped";
  marksDelta: number;
}

export function explainMarkChange(
  sheet: SheetAnswers,
  oldKey: AnswerKeyVersion,
  newKey: AnswerKeyVersion
): QuestionImpact[] {
  const oldById = new Map(oldKey.questions.map((q) => [q.questionId, q]));
  const newById = new Map(newKey.questions.map((q) => [q.questionId, q]));
  const impacts: QuestionImpact[] = [];

  for (const questionId of new Set([...oldById.keys(), ...newById.keys()])) {
    const oldQuestion = oldById.get(questionId);
    const newQuestion = newById.get(questionId);
    const answer = sheet.answers[questionId] ?? null;
    const oldOutcome = outcomeFor(answer, oldQuestion);
    const newOutcome = outcomeFor(answer, newQuestion);
    const oldMarks = marksFor(oldOutcome);
    const newMarks = marksFor(newOutcome);
    if (oldMarks !== newMarks || oldQuestion?.dropped !== newQuestion?.dropped) {
      impacts.push({
        questionId,
        oldAccepted: oldQuestion?.accepted ?? [],
        newAccepted: newQuestion?.accepted ?? [],
        dropped: Boolean(newQuestion?.dropped),
        candidateAnswer: answer,
        oldOutcome,
        newOutcome,
        marksDelta: round2(newMarks - oldMarks)
      });
    }
  }

  return impacts;
}

function outcomeFor(
  answer: string | null,
  question: QuestionKey | undefined
): "correct" | "wrong" | "blank" | "dropped" {
  if (!question) {
    return "blank";
  }
  if (question.dropped) {
    return "dropped";
  }
  if (answer === null || answer === "") {
    return "blank";
  }
  return question.accepted.includes(answer) ? "correct" : "wrong";
}

function marksFor(outcome: "correct" | "wrong" | "blank" | "dropped"): number {
  if (outcome === "correct" || outcome === "dropped") {
    return 1;
  }
  if (outcome === "wrong") {
    return -0.25;
  }
  return 0;
}

export function reviseKey(
  previous: AnswerKeyVersion,
  changes: ReadonlyArray<{ questionId: number; accepted?: string[]; dropped?: boolean }>,
  options: { id: string; publishedAt: string; reason: string }
): AnswerKeyVersion {
  if (!options.reason.trim()) {
    throw new Error("A key revision requires a reason");
  }
  const changed = new Set(changes.map((change) => change.questionId));
  const questions = previous.questions.map((question) => {
    if (!changed.has(question.questionId)) {
      return question;
    }
    const change = changes.find((item) => item.questionId === question.questionId)!;
    return {
      questionId: question.questionId,
      accepted: change.accepted ?? question.accepted,
      ...(change.dropped !== undefined ? { dropped: change.dropped } : {})
    };
  });
  return {
    id: options.id,
    shiftId: previous.shiftId,
    version: previous.version + 1,
    status: "revised",
    questions,
    publishedAt: options.publishedAt,
    reason: options.reason
  };
}

export function rescoreShift(
  sheets: readonly SheetAnswers[],
  key: AnswerKeyVersion,
  scoredAt: string
): RawScore[] {
  return sheets
    .filter((sheet) => sheet.shiftId === key.shiftId)
    .map((sheet) => scoreSheet(sheet, key, scoredAt));
}

export function rebuildMeritFromHistory(input: {
  scores: readonly RawScore[];
  candidates: Readonly<Record<string, CandidateInfo>>;
  normalisation: NormalisationVersion;
}): MeritRow[] {
  return buildMerit(input.scores, input.candidates, input.normalisation);
}

export function meritMatches(
  left: readonly MeritRow[],
  right: readonly MeritRow[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const rightById = new Map(right.map((row) => [row.applicationId, row]));
  for (const row of left) {
    const other = rightById.get(row.applicationId);
    if (
      !other ||
      other.rank !== row.rank ||
      other.sheetId !== row.sheetId ||
      other.normalisedMarks !== row.normalisedMarks ||
      other.rawMarks !== row.rawMarks ||
      other.wrong !== row.wrong ||
      other.keyVersionId !== row.keyVersionId ||
      other.normalisationVersionId !== row.normalisationVersionId
    ) {
      return false;
    }
  }
  return true;
}
