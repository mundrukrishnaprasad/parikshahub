import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@parikshahub/db";
import {
  buildMerit,
  computeNormalisation,
  meritMatches,
  scoreSheet,
  type AnswerKeyVersion,
  type CandidateInfo,
  type MeritRow,
  type NormalisationVersion,
  type QuestionKey,
  type RawScore,
  type SheetAnswers
} from "@parikshahub/domain";
import { getApplicationsByIds } from "./applicationDirectory.js";
import { appendEvent } from "./outbox.js";

function parseQuestions(value: unknown): QuestionKey[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => {
      if (!item || typeof item !== "object") {
        return undefined;
      }
      const record = item as Record<string, unknown>;
      if (typeof record.questionId !== "number" || !Array.isArray(record.accepted)) {
        return undefined;
      }
      const accepted = record.accepted.filter(
        (answer): answer is string => typeof answer === "string"
      );
      return {
        questionId: record.questionId,
        accepted,
        ...(record.dropped === true ? { dropped: true } : {})
      };
    })
    .filter((item): item is QuestionKey => Boolean(item));
}

export function toDomainKey(row: {
  id: string;
  shiftId: string;
  version: number;
  status: string;
  questions: unknown;
  publishedAt: Date;
  reason: string | null;
}): AnswerKeyVersion {
  return {
    id: row.id,
    shiftId: row.shiftId,
    version: row.version,
    status:
      row.status === "final"
        ? "final"
        : row.status === "revised"
          ? "revised"
          : "provisional",
    questions: parseQuestions(row.questions),
    publishedAt: row.publishedAt.toISOString(),
    ...(row.reason ? { reason: row.reason } : {})
  };
}

export async function latestKeys(
  prisma: PrismaClient
): Promise<Map<string, AnswerKeyVersion>> {
  const rows = await prisma.answerKey.findMany({
    orderBy: [{ shiftId: "asc" }, { version: "desc" }]
  });
  const map = new Map<string, AnswerKeyVersion>();
  for (const row of rows) {
    if (!map.has(row.shiftId)) {
      map.set(row.shiftId, toDomainKey(row));
    }
  }
  return map;
}

function rawScoreFromRow(row: {
  applicationId: string;
  shiftId: string;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
  rawMarks: number;
  keyVersionId: string;
  sheetImageKey: string;
  scoredAt: Date;
  sheet: { sheetId: string };
}): RawScore {
  return {
    sheetId: row.sheet.sheetId,
    applicationId: row.applicationId,
    shiftId: row.shiftId,
    correct: row.correct,
    wrong: row.wrong,
    blank: row.blank,
    dropped: row.dropped,
    rawMarks: row.rawMarks,
    keyVersionId: row.keyVersionId,
    sheetImageKey: row.sheetImageKey,
    scoredAt: row.scoredAt.toISOString()
  };
}

export async function latestScores(
  prisma: PrismaClient,
  keys?: Map<string, AnswerKeyVersion>
): Promise<RawScore[]> {
  const keyMap = keys ?? (await latestKeys(prisma));
  const keyIds = [...keyMap.values()].map((key) => key.id);
  if (keyIds.length === 0) {
    return [];
  }
  const rows = await prisma.score.findMany({
    where: { keyVersionId: { in: keyIds } },
    orderBy: { sheetId: "asc" },
    include: { sheet: { select: { sheetId: true } } }
  });
  return rows.map(rawScoreFromRow);
}

export async function candidateInfo(
  _prisma: PrismaClient,
  applicationIds: readonly string[]
): Promise<Record<string, CandidateInfo>> {
  const applications = await getApplicationsByIds(applicationIds);
  const result: Record<string, CandidateInfo> = {};
  for (const application of applications) {
    result[application.id] = {
      applicationId: application.id,
      dateOfBirth: application.dateOfBirth.slice(0, 10),
      name: application.name
    };
  }
  return result;
}

export async function computeAndPersistNormalisation(
  prisma: PrismaClient,
  input: { reason?: string; now: string; keys?: Map<string, AnswerKeyVersion> }
): Promise<{ normalisation: NormalisationVersion; scores: RawScore[]; keys: Map<string, AnswerKeyVersion> }> {
  const keys = input.keys ?? (await latestKeys(prisma));
  const scores = await latestScores(prisma, keys);
  const previous = await prisma.normalisation.findFirst({
    orderBy: { version: "desc" }
  });
  const version = (previous?.version ?? 0) + 1;
  const normalisation = computeNormalisation(scores, {
    id: `norm_v${version}_${randomUUID().slice(0, 8)}`,
    version,
    computedAt: input.now,
    keyVersionIds: Object.fromEntries(
      [...keys.entries()].map(([shiftId, key]) => [shiftId, key.id])
    ),
    ...(input.reason ? { reason: input.reason } : {})
  });
  await prisma.normalisation.create({
    data: {
      id: normalisation.id,
      version: normalisation.version,
      shiftStatistics: normalisation.shiftStatistics as unknown as Prisma.InputJsonValue,
      overallMean: normalisation.overallMean,
      overallStandardDeviation: normalisation.overallStandardDeviation,
      computedAt: new Date(normalisation.computedAt),
      keyVersionIds: normalisation.keyVersionIds as unknown as Prisma.InputJsonValue,
      reason: normalisation.reason ?? null
    }
  });
  return { normalisation, scores, keys };
}

export interface ResultRevisionSummary {
  revision: number;
  created: boolean;
  candidateCount: number;
  changedCandidates: number;
  affectedDepartmentIds: string[];
  announcedAt: string;
  publishedAt: string;
}

async function announcedAtFor(prisma: PrismaClient): Promise<string | undefined> {
  const setting = await prisma.setting.findUnique({
    where: { key: "results.announcedAt" }
  });
  if (!setting) {
    return undefined;
  }
  const value = setting.value;
  return typeof value === "string" ? value : undefined;
}

export async function persistResultRevision(
  prisma: PrismaClient,
  input: {
    reason: string;
    now: string;
    mode: "initial" | "revision";
    normalisation?: NormalisationVersion;
    scores?: RawScore[];
    keys?: Map<string, AnswerKeyVersion>;
  }
): Promise<ResultRevisionSummary> {
  const keys = input.keys ?? (await latestKeys(prisma));
  const scores = input.scores ?? (await latestScores(prisma, keys));
  const normalisation =
    input.normalisation ??
    (
      await computeAndPersistNormalisation(prisma, {
        reason: input.reason,
        now: input.now,
        keys
      })
    ).normalisation;
  const candidates = await candidateInfo(
    prisma,
    scores.map((score) => score.applicationId)
  );
  const merit = buildMerit(scores, candidates, normalisation);
  const previous = await prisma.resultRevision.findFirst({
    orderBy: { revision: "desc" },
    include: { rows: true }
  });
  const announcedAt =
    previous?.announcedAt.toISOString() ??
    (await announcedAtFor(prisma)) ??
    input.now;

  if (previous) {
    const previousMerit: MeritRow[] = previous.rows.map((row) => ({
      applicationId: row.applicationId,
      sheetId: row.sheetId,
      rank: row.rank,
      normalisedMarks: row.normalisedMarks,
      rawMarks: row.rawMarks,
      wrong: row.wrong,
      dateOfBirth: row.dateOfBirth.toISOString().slice(0, 10),
      shiftId: row.shiftId,
      keyVersionId: row.keyVersionId,
      normalisationVersionId: row.normalisationVersionId
    }));
    if (input.mode === "initial" && meritMatches(previousMerit, merit)) {
      return {
        revision: previous.revision,
        created: false,
        candidateCount: previous.candidateCount,
        changedCandidates: 0,
        affectedDepartmentIds: [],
        announcedAt: previous.announcedAt.toISOString(),
        publishedAt: previous.publishedAt.toISOString()
      };
    }
  }

  const revision = (previous?.revision ?? 0) + 1;
  const previousById = new Map(
    (previous?.rows ?? []).map((row) => [row.applicationId, row])
  );
  let changedCandidates = 0;
  for (const row of merit) {
    const old = previousById.get(row.applicationId);
    if (
      !old ||
      old.rank !== row.rank ||
      old.normalisedMarks !== row.normalisedMarks
    ) {
      changedCandidates += 1;
    }
  }
  const departments = await prisma.department.findMany({ select: { id: true } });
  const affectedDepartmentIds = departments.map((department) => department.id).sort();

  await prisma.$transaction(
    async (tx) => {
      await tx.resultRevision.create({
        data: {
          id: `result_revision_${revision}`,
          revision,
          reason: input.reason,
          publishedAt: new Date(input.now),
          announcedAt: new Date(announcedAt),
          normalisationId: normalisation.id,
          keyVersionIds: normalisation.keyVersionIds,
          candidateCount: merit.length
        }
      });
      for (let index = 0; index < merit.length; index += 5_000) {
        const chunk = merit.slice(index, index + 5_000);
        await tx.resultRow.createMany({
          data: chunk.map((row) => ({
            id: `rr_${revision}_${row.applicationId}`,
            revision,
            applicationId: row.applicationId,
            sheetId: row.sheetId,
            rank: row.rank,
            normalisedMarks: row.normalisedMarks,
            rawMarks: row.rawMarks,
            wrong: row.wrong,
            dateOfBirth: new Date(`${row.dateOfBirth}T00:00:00.000Z`),
            shiftId: row.shiftId,
            keyVersionId: row.keyVersionId,
            normalisationVersionId: row.normalisationVersionId
          }))
        });
      }
      if (revision === 1) {
        await appendEvent(tx, {
          type: "result.published",
          version: 2,
          producer: "scoring",
          correlationId: `result_revision_${revision}`,
          occurredAt: input.now,
          payload: {
            revision,
            publishedAt: input.now,
            announcedAt,
            candidateCount: merit.length,
            reason: input.reason
          }
        });
      } else {
        await appendEvent(tx, {
          type: "result.revised",
          producer: "scoring",
          correlationId: `result_revision_${revision}`,
          occurredAt: input.now,
          payload: {
            revision,
            previousRevision: revision - 1,
            publishedAt: input.now,
            reason: input.reason,
            changedCandidates,
            affectedDepartmentIds
          }
        });
      }
    },
    { maxWait: 15_000, timeout: 180_000 }
  );

  return {
    revision,
    created: true,
    candidateCount: merit.length,
    changedCandidates,
    affectedDepartmentIds,
    announcedAt,
    publishedAt: input.now
  };
}

export interface PublicationCheck {
  ok: boolean;
  blockers: string[];
  expectedSheets: number;
  scoredSheets: number;
  reviewSheets: number;
  incompleteBatches: number;
}

export async function checkPublicationReadiness(
  prisma: PrismaClient
): Promise<PublicationCheck> {
  const [sheets, batches, keys] = await Promise.all([
    prisma.sheet.findMany({
      select: { sheetId: true, status: true, shiftId: true }
    }),
    prisma.uploadBatch.findMany({ select: { completedAt: true } }),
    latestKeys(prisma)
  ]);
  const expected = sheets.filter((sheet) => sheet.status !== "flagged_absent");
  const review = sheets.filter(
    (sheet) => sheet.status === "review" || sheet.status === "corrupt"
  );
  const keyIds = [...keys.values()].map((key) => key.id);
  const scores = keyIds.length
    ? await prisma.score.findMany({
        where: { keyVersionId: { in: keyIds } },
        select: { sheet: { select: { sheetId: true } } }
      })
    : [];
  const scoredSheetIds = new Set(scores.map((score) => score.sheet.sheetId));
  const scored = expected.filter((sheet) => scoredSheetIds.has(sheet.sheetId));
  const incompleteBatches = batches.filter((batch) => !batch.completedAt).length;
  const blockers: string[] = [];
  if (scored.length !== expected.length) {
    blockers.push(
      `${expected.length - scored.length} sheets are not scored against the final key`
    );
  }
  if (review.length > 0) {
    blockers.push(`${review.length} sheets are still in human review`);
  }
  if (incompleteBatches > 0) {
    blockers.push(`${incompleteBatches} upload batches are incomplete`);
  }
  for (const [shiftId, key] of keys) {
    if (key.status !== "final") {
      blockers.push(`shift ${shiftId} key ${key.id} is ${key.status}`);
    }
  }
  if (keys.size === 0) {
    blockers.push("no answer key has been published");
  }
  return {
    ok: blockers.length === 0,
    blockers,
    expectedSheets: expected.length,
    scoredSheets: scored.length,
    reviewSheets: review.length,
    incompleteBatches
  };
}

export interface RebuildResult {
  revision: number;
  candidateCount: number;
  matches: boolean;
  rebuilt: boolean;
}

/**
 * Scenario 18: delete the materialised merit rows for the latest revision and
 * rebuild them from scores, answer-key versions and the normalisation version
 * that produced the published result. The rebuild is exact because it reads
 * history, not the rows it is replacing.
 */
export async function rebuildLatestResultRevision(
  prisma: PrismaClient,
  input: { replace?: boolean } = {}
): Promise<RebuildResult> {
  const revision = await prisma.resultRevision.findFirst({
    orderBy: { revision: "desc" },
    include: { rows: true }
  });
  if (!revision) {
    throw new Error("No result revision has been published");
  }
  const normalisationRow = await prisma.normalisation.findUnique({
    where: { id: revision.normalisationId }
  });
  if (!normalisationRow) {
    throw new Error(`Normalisation ${revision.normalisationId} is missing`);
  }
  const normalisation: NormalisationVersion = {
    id: normalisationRow.id,
    version: normalisationRow.version,
    shiftStatistics: normalisationRow.shiftStatistics as unknown as Record<
      string,
      { shiftId: string; count: number; mean: number; standardDeviation: number }
    >,
    overallMean: normalisationRow.overallMean,
    overallStandardDeviation: normalisationRow.overallStandardDeviation,
    computedAt: normalisationRow.computedAt.toISOString(),
    keyVersionIds: normalisationRow.keyVersionIds as unknown as Record<string, string>,
    ...(normalisationRow.reason ? { reason: normalisationRow.reason } : {})
  };

  const keyIds = [...new Set(Object.values(normalisation.keyVersionIds))];
  const keyRows = await prisma.answerKey.findMany({
    where: { id: { in: keyIds } }
  });
  const keys = new Map<string, AnswerKeyVersion>(
    keyRows.map((row) => [row.shiftId, toDomainKey(row)])
  );

  const publishedSheetIds = [...new Set(revision.rows.map((row) => row.sheetId))];
  const sheetRows = await prisma.sheet.findMany({
    where: { sheetId: { in: publishedSheetIds } },
    select: { id: true, sheetId: true }
  });
  const dbSheetIdByBusinessId = new Map(
    sheetRows.map((row) => [row.sheetId, row.id])
  );
  const dbSheetIds = [...dbSheetIdByBusinessId.values()];
  const scoreRows = await prisma.score.findMany({
    where: {
      sheetId: { in: dbSheetIds },
      keyVersionId: { in: keyIds }
    },
    include: { sheet: { select: { sheetId: true } } }
  });
  const scoreBySheetAndKey = new Map(
    scoreRows.map((row) => [`${row.sheet.sheetId}:${row.keyVersionId}`, row])
  );

  const scores: RawScore[] = [];
  for (const row of revision.rows) {
    const score = scoreBySheetAndKey.get(`${row.sheetId}:${row.keyVersionId}`);
    if (!score) {
      throw new Error(
        `Missing score for sheet ${row.sheetId} and key ${row.keyVersionId}`
      );
    }
    scores.push(rawScoreFromRow(score));
  }

  const candidates = await candidateInfo(
    prisma,
    revision.rows.map((row) => row.applicationId)
  );
  const rebuilt = buildMerit(scores, candidates, normalisation);
  const published: MeritRow[] = revision.rows.map((row) => ({
    applicationId: row.applicationId,
    sheetId: row.sheetId,
    rank: row.rank,
    normalisedMarks: row.normalisedMarks,
    rawMarks: row.rawMarks,
    wrong: row.wrong,
    dateOfBirth: row.dateOfBirth.toISOString().slice(0, 10),
    shiftId: row.shiftId,
    keyVersionId: row.keyVersionId,
    normalisationVersionId: row.normalisationVersionId
  }));
  const matches = meritMatches(published, rebuilt);

  if (input.replace) {
    await prisma.$transaction(
      async (tx) => {
        await tx.resultRow.deleteMany({ where: { revision: revision.revision } });
        for (let index = 0; index < rebuilt.length; index += 5_000) {
          const chunk = rebuilt.slice(index, index + 5_000);
          await tx.resultRow.createMany({
            data: chunk.map((row) => ({
              id: `rr_${revision.revision}_${row.applicationId}`,
              revision: revision.revision,
              applicationId: row.applicationId,
              sheetId: row.sheetId,
              rank: row.rank,
              normalisedMarks: row.normalisedMarks,
              rawMarks: row.rawMarks,
              wrong: row.wrong,
              dateOfBirth: new Date(`${row.dateOfBirth}T00:00:00.000Z`),
              shiftId: row.shiftId,
              keyVersionId: row.keyVersionId,
              normalisationVersionId: row.normalisationVersionId
            }))
          });
        }
      },
      { maxWait: 15_000, timeout: 180_000 }
    );
  }

  return {
    revision: revision.revision,
    candidateCount: rebuilt.length,
    matches,
    rebuilt: Boolean(input.replace)
  };
}

export interface RescoreResult {
  shiftId: string;
  keyVersionId: string;
  scored: number;
  normalisationVersion: number;
  revision?: ResultRevisionSummary;
  revisionBlockedBy?: string[];
}

/**
 * Re-scores every sheet in a shift against one key version. The unique
 * (sheetId, keyVersionId) row makes replay safe, and the raw marks keep a
 * pointer to the image and both versions.
 */
export async function rescoreShift(
  prisma: PrismaClient,
  input: {
    shiftId: string;
    keyVersionId: string;
    reason: string;
    now: string;
    offset?: number;
    limit?: number;
    finalize?: boolean;
  }
): Promise<RescoreResult & { nextOffset: number; total: number }> {
  const keyRow = await prisma.answerKey.findUnique({
    where: { id: input.keyVersionId }
  });
  if (!keyRow) {
    throw new Error(`Unknown key version ${input.keyVersionId}`);
  }
  const key = toDomainKey(keyRow);
  const total = await prisma.sheet.count({ where: { shiftId: input.shiftId } });
  const offset = input.offset ?? 0;
  const limit = input.limit ?? total;
  const sheets = await prisma.sheet.findMany({
    where: { shiftId: input.shiftId },
    orderBy: { sheetId: "asc" },
    skip: offset,
    take: limit
  });
  const scores = sheets.map((sheet) =>
    scoreSheet(
      {
        sheetId: sheet.sheetId,
        applicationId: sheet.applicationId,
        shiftId: sheet.shiftId,
        imageKey: sheet.imageKey,
        answers:
          sheet.answers && typeof sheet.answers === "object"
            ? (sheet.answers as Record<number, string | null>)
            : {}
      },
      key,
      input.now
    )
  );
  const dbSheetIdByBusinessId = new Map(
    sheets.map((sheet) => [sheet.sheetId, sheet.id])
  );

  await prisma.$transaction(
    async (tx) => {
      for (const score of scores) {
        const dbSheetId = dbSheetIdByBusinessId.get(score.sheetId);
        if (!dbSheetId) {
          continue;
        }
        await tx.score.upsert({
          where: {
            sheetId_keyVersionId: {
              sheetId: dbSheetId,
              keyVersionId: score.keyVersionId
            }
          },
          update: {
            correct: score.correct,
            wrong: score.wrong,
            blank: score.blank,
            dropped: score.dropped,
            rawMarks: score.rawMarks,
            sheetImageKey: score.sheetImageKey,
            scoredAt: new Date(score.scoredAt)
          },
          create: {
            id: `score_${dbSheetId}_${score.keyVersionId}`,
            sheetId: dbSheetId,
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
        await tx.sheet.update({
          where: { id: dbSheetId },
          data: { status: "scored", scoredAt: new Date(score.scoredAt) }
        });
      }
      if (scores.length > 0) {
        await appendEvent(tx, {
          type: "sheet.scored",
          producer: "scoring",
          correlationId: `rescore_${input.keyVersionId}`,
          occurredAt: input.now,
          payload: {
            sheetId: scores[0]!.sheetId,
            applicationId: scores[0]!.applicationId,
            shiftId: input.shiftId,
            keyVersionId: input.keyVersionId,
            rawMarks: scores[0]!.rawMarks,
            scoredAt: input.now
          }
        });
      }
    },
    { maxWait: 15_000, timeout: 180_000 }
  );

  const nextOffset = offset + scores.length;
  const finalize = input.finalize ?? nextOffset >= total;
  if (!finalize) {
    return {
      shiftId: input.shiftId,
      keyVersionId: input.keyVersionId,
      scored: scores.length,
      normalisationVersion: 0,
      nextOffset,
      total
    };
  }

  const keys = await latestKeys(prisma);
  const allScores = await latestScores(prisma, keys);
  const normalisationResult = await computeAndPersistNormalisation(prisma, {
    reason: input.reason,
    now: input.now,
    keys
  });
  const hasPublished = await prisma.resultRevision.findFirst({
    orderBy: { revision: "desc" }
  });
  let revision: ResultRevisionSummary | undefined;
  let revisionBlockedBy: string[] | undefined;
  if (hasPublished) {
    // Invariant 6 applies to corrections too: do not publish a revision while
    // any sheet is unscored or still in human review.
    const readiness = await checkPublicationReadiness(prisma);
    if (readiness.ok) {
      revision = await persistResultRevision(prisma, {
        reason: input.reason,
        now: input.now,
        mode: "revision",
        normalisation: normalisationResult.normalisation,
        scores: allScores,
        keys
      });
    } else {
      revisionBlockedBy = readiness.blockers;
    }
  }
  return {
    shiftId: input.shiftId,
    keyVersionId: input.keyVersionId,
    scored: scores.length,
    normalisationVersion: normalisationResult.normalisation.version,
    nextOffset,
    total,
    ...(revision ? { revision } : {}),
    ...(revisionBlockedBy ? { revisionBlockedBy } : {})
  };
}

export async function scoreOneSheet(
  prisma: PrismaClient,
  input: { sheetId: string; now: string }
): Promise<RawScore> {
  const sheet = await prisma.sheet.findUnique({
    where: { sheetId: input.sheetId }
  });
  if (!sheet) {
    throw new Error(`Unknown sheet ${input.sheetId}`);
  }
  const keys = await latestKeys(prisma);
  const key = keys.get(sheet.shiftId);
  if (!key) {
    throw new Error(`No key for shift ${sheet.shiftId}`);
  }
  const score = scoreSheet(
    {
      sheetId: sheet.sheetId,
      applicationId: sheet.applicationId,
      shiftId: sheet.shiftId,
      imageKey: sheet.imageKey,
      answers:
        sheet.answers && typeof sheet.answers === "object"
          ? (sheet.answers as Record<number, string | null>)
          : {}
    },
    key,
    input.now
  );
  await prisma.$transaction(async (tx) => {
    await tx.score.upsert({
      where: {
        sheetId_keyVersionId: {
          sheetId: sheet.id,
          keyVersionId: score.keyVersionId
        }
      },
      update: {
        correct: score.correct,
        wrong: score.wrong,
        blank: score.blank,
        dropped: score.dropped,
        rawMarks: score.rawMarks,
        scoredAt: new Date(score.scoredAt)
      },
      create: {
        id: `score_${sheet.id}_${score.keyVersionId}`,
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
    await tx.sheet.update({
      where: { id: sheet.id },
      data: { status: "scored", scoredAt: new Date(score.scoredAt) }
    });
    await appendEvent(tx, {
      type: "sheet.scored",
      producer: "scoring",
      correlationId: `score_${sheet.sheetId}`,
      occurredAt: input.now,
      payload: {
        sheetId: score.sheetId,
        applicationId: score.applicationId,
        shiftId: score.shiftId,
        keyVersionId: score.keyVersionId,
        rawMarks: score.rawMarks,
        scoredAt: input.now
      }
    });
  });
  return score;
}

export function parseStoredSheetAnswers(value: unknown): Record<number, string | null> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return value as Record<number, string | null>;
}

export type { SheetAnswers };
