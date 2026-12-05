/**
 * Admit card generation.
 *
 * Generation is a resumable, idempotent background job. A card is identified by
 * (applicationId, version), so replaying a job can never create a duplicate. A
 * worker persists the state after every card, which is what lets a killed
 * worker resume without gaps.
 *
 * Reissue work carries a higher priority than bulk work. The old card stays
 * valid until the replacement is ready; at that point the old card is
 * invalidated and its QR token stops verifying.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { AccessibilityNeed } from "./allocation.js";

export type AdmitCardStatus = "pending" | "ready" | "failed" | "invalid";

export interface AdmitCard {
  id: string;
  applicationId: string;
  version: number;
  status: AdmitCardStatus;
  centreId: string;
  districtId: string;
  shiftId: string;
  photoVersion: number;
  objectKey?: string;
  qrToken: string;
  issuedAt?: string;
  invalidatedAt?: string;
  replacedBy?: string;
  accessibility: AccessibilityNeed;
}

export type GenerationReason = "bulk" | "photo_update" | "reissue";

export interface GenerationJob {
  applicationId: string;
  version: number;
  priority: number;
  reason: GenerationReason;
  centreId: string;
  districtId: string;
  shiftId: string;
  photoVersion: number;
  accessibility: AccessibilityNeed;
}

export interface GenerationState {
  cards: AdmitCard[];
  queue: GenerationJob[];
  completedJobKeys: string[];
  killed: boolean;
}

export interface CardAssignment {
  applicationId: string;
  centreId: string;
  districtId: string;
  shiftId: string;
  accessibility: AccessibilityNeed;
}

export const BULK_PRIORITY = 10;
export const PHOTO_PRIORITY = 100;
export const REISSUE_PRIORITY = 200;

export function cardId(applicationId: string, version: number): string {
  return `ac_${applicationId}_v${version}`;
}

export function jobKey(job: GenerationJob): string {
  return `${job.applicationId}:${job.version}`;
}

export function emptyGenerationState(): GenerationState {
  return { cards: [], queue: [], completedJobKeys: [], killed: false };
}

export function signCardToken(
  secret: string,
  card: Pick<AdmitCard, "id" | "applicationId" | "version">
): string {
  const signature = createHmac("sha256", secret)
    .update(`${card.id}:${card.applicationId}:${card.version}`)
    .digest("base64url");
  return `${card.id}.${card.version}.${signature}`;
}

export type CardVerification = "valid" | "invalid" | "unknown";

export function verifyCardToken(
  secret: string,
  cards: readonly AdmitCard[],
  token: string
): CardVerification {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return "invalid";
  }
  const [id, versionText, signature] = parts;
  if (!id || !versionText || !signature) {
    return "invalid";
  }
  const version = Number(versionText);
  if (!Number.isInteger(version)) {
    return "invalid";
  }
  const card = cards.find((candidate) => candidate.id === id);
  if (!card) {
    return "unknown";
  }
  const expected = createHmac("sha256", secret)
    .update(`${card.id}:${card.applicationId}:${card.version}`)
    .digest("base64url");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  const signatureOk =
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer);

  if (!signatureOk || card.version !== version) {
    return "invalid";
  }
  return card.status === "ready" ? "valid" : "invalid";
}

function latestCard(
  cards: readonly AdmitCard[],
  applicationId: string
): AdmitCard | undefined {
  return cards
    .filter((card) => card.applicationId === applicationId)
    .sort((a, b) => b.version - a.version)[0];
}

export function planBulkGeneration(
  assignments: readonly CardAssignment[],
  state: GenerationState,
  photoVersions: Readonly<Record<string, number>> = {}
): GenerationState {
  const queue = [...state.queue];
  const queued = new Set(queue.map(jobKey));

  for (const assignment of assignments) {
    const photoVersion = photoVersions[assignment.applicationId] ?? 1;
    const current = latestCard(state.cards, assignment.applicationId);
    if (current && current.status === "ready" && current.photoVersion === photoVersion) {
      continue;
    }
    if (current && current.status === "pending" && current.photoVersion === photoVersion) {
      continue;
    }
    const version = (current?.version ?? 0) + 1;
    const job: GenerationJob = {
      applicationId: assignment.applicationId,
      version,
      priority: BULK_PRIORITY,
      reason: "bulk",
      centreId: assignment.centreId,
      districtId: assignment.districtId,
      shiftId: assignment.shiftId,
      photoVersion,
      accessibility: assignment.accessibility
    };
    if (!queued.has(jobKey(job))) {
      queue.push(job);
      queued.add(jobKey(job));
    }
  }

  return { ...state, queue: sortQueue(queue), killed: false };
}

export function enqueuePhotoUpdate(
  state: GenerationState,
  assignment: CardAssignment,
  photoVersion: number
): { state: GenerationState; job: GenerationJob } {
  const current = latestCard(state.cards, assignment.applicationId);
  const version = (current?.version ?? 0) + 1;
  const job: GenerationJob = {
    applicationId: assignment.applicationId,
    version,
    priority: PHOTO_PRIORITY,
    reason: "photo_update",
    centreId: assignment.centreId,
    districtId: assignment.districtId,
    shiftId: assignment.shiftId,
    photoVersion,
    accessibility: assignment.accessibility
  };
  const queue = sortQueue([
    ...state.queue.filter(
      (candidate) => candidate.applicationId !== assignment.applicationId
    ),
    job
  ]);
  return { state: { ...state, queue, killed: false }, job };
}

export function enqueueReissue(
  state: GenerationState,
  assignment: CardAssignment,
  reason: "centre_cancelled" | "reissue",
  photoVersion: number
): { state: GenerationState; job: GenerationJob } {
  const current = latestCard(state.cards, assignment.applicationId);
  const version = (current?.version ?? 0) + 1;
  const job: GenerationJob = {
    applicationId: assignment.applicationId,
    version,
    priority: REISSUE_PRIORITY,
    reason: "reissue",
    centreId: assignment.centreId,
    districtId: assignment.districtId,
    shiftId: assignment.shiftId,
    photoVersion,
    accessibility: assignment.accessibility
  };
  void reason;
  const queue = sortQueue([
    ...state.queue.filter(
      (candidate) => candidate.applicationId !== assignment.applicationId
    ),
    job
  ]);
  return { state: { ...state, queue, killed: false }, job };
}

function sortQueue(queue: GenerationJob[]): GenerationJob[] {
  return [...queue].sort((a, b) => {
    if (a.priority !== b.priority) {
      return b.priority - a.priority;
    }
    if (a.applicationId !== b.applicationId) {
      return a.applicationId < b.applicationId ? -1 : 1;
    }
    return a.version - b.version;
  });
}

export interface RenderCardInput {
  job: GenerationJob;
  objectKey: string;
  secret: string;
}

export type CardRenderer = (input: RenderCardInput) => {
  objectKey: string;
};

/**
 * Processes at most `maxJobs` queued cards. `killAfter` simulates the worker
 * process dying: the state is returned with the remaining queue intact and the
 * partially processed card is never written.
 */
export function runGeneration(
  state: GenerationState,
  options: {
    secret: string;
    now: string;
    maxJobs?: number;
    killAfter?: number;
    renderer?: CardRenderer;
    isKilled?: () => boolean;
  }
): { state: GenerationState; processed: number } {
  let working: GenerationState = { ...state, queue: sortQueue(state.queue), killed: false };
  const maxJobs = options.maxJobs ?? working.queue.length;
  let processed = 0;

  while (working.queue.length > 0 && processed < maxJobs) {
    if (options.isKilled?.() || (options.killAfter !== undefined && processed >= options.killAfter)) {
      working = { ...working, killed: true };
      break;
    }

    const job = working.queue[0]!;
    const key = jobKey(job);
    if (working.completedJobKeys.includes(key)) {
      working = { ...working, queue: working.queue.slice(1) };
      continue;
    }

    const existing = working.cards.find(
      (card) => card.id === cardId(job.applicationId, job.version)
    );
    if (existing?.status === "ready") {
      working = {
        ...working,
        queue: working.queue.slice(1),
        completedJobKeys: [...working.completedJobKeys, key]
      };
      continue;
    }

    const id = cardId(job.applicationId, job.version);
    const provisional: AdmitCard = {
      id,
      applicationId: job.applicationId,
      version: job.version,
      status: "pending",
      centreId: job.centreId,
      districtId: job.districtId,
      shiftId: job.shiftId,
      photoVersion: job.photoVersion,
      qrToken: "",
      accessibility: job.accessibility
    };
    const rendered =
      options.renderer?.({ job, objectKey: `admit-cards/${id}.pdf`, secret: options.secret }) ??
      { objectKey: `admit-cards/${id}.pdf` };

    const ready: AdmitCard = {
      ...provisional,
      status: "ready",
      objectKey: rendered.objectKey,
      qrToken: signCardToken(options.secret, provisional),
      issuedAt: options.now
    };

    const cards = working.cards.map((card) => {
      if (
        card.applicationId === job.applicationId &&
        card.status === "ready" &&
        card.version < job.version
      ) {
        return {
          ...card,
          status: "invalid" as const,
          invalidatedAt: options.now,
          replacedBy: ready.id
        };
      }
      return card;
    });
    const index = cards.findIndex((card) => card.id === id);
    if (index >= 0) {
      cards[index] = ready;
    } else {
      cards.push(ready);
    }

    working = {
      ...working,
      cards,
      queue: working.queue.slice(1),
      completedJobKeys: [...working.completedJobKeys, key]
    };
    processed += 1;
  }

  return { state: working, processed };
}

export interface AdmitCardStatusView {
  applicationId: string;
  status: "not_generated" | "queued" | "ready" | "invalid" | "failed";
  cardId?: string;
  version?: number;
  objectKey?: string;
  qrToken?: string;
  queuePosition?: number;
  issuedAt?: string;
  invalidatedAt?: string;
}

export function getCardStatus(
  state: GenerationState,
  applicationId: string
): AdmitCardStatusView {
  const current = latestCard(state.cards, applicationId);
  const queued = state.queue.findIndex((job) => job.applicationId === applicationId);
  if (!current) {
    return queued >= 0
      ? { applicationId, status: "queued", queuePosition: queued + 1 }
      : { applicationId, status: "not_generated" };
  }
  if (current.status === "ready") {
    return {
      applicationId,
      status: "ready",
      cardId: current.id,
      version: current.version,
      objectKey: current.objectKey,
      qrToken: current.qrToken,
      issuedAt: current.issuedAt
    };
  }
  if (current.status === "invalid") {
    return {
      applicationId,
      status: "invalid",
      cardId: current.id,
      version: current.version,
      invalidatedAt: current.invalidatedAt,
      queuePosition: queued >= 0 ? queued + 1 : undefined
    };
  }
  return {
    applicationId,
    status: current.status === "failed" ? "failed" : "queued",
    cardId: current.id,
    version: current.version,
    queuePosition: queued >= 0 ? queued + 1 : undefined
  };
}

export function verifyAdmitCardInvariant(state: GenerationState): {
  ok: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  const readyByApplication = new Map<string, AdmitCard[]>();
  for (const card of state.cards) {
    if (card.status !== "ready") {
      continue;
    }
    const list = readyByApplication.get(card.applicationId) ?? [];
    list.push(card);
    readyByApplication.set(card.applicationId, list);
  }
  for (const [applicationId, cards] of readyByApplication) {
    if (cards.length > 1) {
      violations.push(`application ${applicationId} has ${cards.length} valid cards`);
    }
  }
  for (const card of state.cards) {
    if (card.status === "invalid" && !card.replacedBy) {
      violations.push(`invalid card ${card.id} does not name its replacement`);
    }
  }
  return { ok: violations.length === 0, violations };
}
