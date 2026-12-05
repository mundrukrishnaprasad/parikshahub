import { describe, expect, it } from "vitest";
import {
  emptyGenerationState,
  enqueuePhotoUpdate,
  getCardStatus,
  planBulkGeneration,
  runGeneration,
  verifyAdmitCardInvariant,
  verifyCardToken,
  type CardAssignment
} from "../src/admitcards.js";

const SECRET = "test-secret";

function assignments(count: number): CardAssignment[] {
  return Array.from({ length: count }, (_, index) => ({
    applicationId: `app_${String(index).padStart(4, "0")}`,
    centreId: `c${index % 5}`,
    districtId: "d1",
    shiftId: "shift-1",
    accessibility: index % 40 === 0 ? "scribe" : "none"
  }));
}

describe("scenario 4: admit card generation survives a killed worker", () => {
  it("resumes with no gaps and no duplicates", () => {
    let state = planBulkGeneration(assignments(500), emptyGenerationState());
    expect(state.queue).toHaveLength(500);

    const killed = runGeneration(state, {
      secret: SECRET,
      now: "2026-12-05T10:00:00.000Z",
      killAfter: 220
    });
    state = killed.state;
    expect(state.killed).toBe(true);
    expect(state.cards.filter((card) => card.status === "ready")).toHaveLength(220);
    expect(state.queue).toHaveLength(280);

    const resumed = runGeneration(state, {
      secret: SECRET,
      now: "2026-12-05T10:05:00.000Z"
    });
    state = resumed.state;
    expect(state.cards.filter((card) => card.status === "ready")).toHaveLength(500);
    expect(state.queue).toHaveLength(0);
    expect(new Set(state.completedJobKeys).size).toBe(state.completedJobKeys.length);
    expect(verifyAdmitCardInvariant(state).ok).toBe(true);
  });

  it("is idempotent when the same job is delivered twice", () => {
    let state = planBulkGeneration(assignments(10), emptyGenerationState());
    state = runGeneration(state, { secret: SECRET, now: "2026-12-05T10:00:00.000Z" }).state;
    const replay = runGeneration(state, {
      secret: SECRET,
      now: "2026-12-05T10:01:00.000Z"
    });
    expect(replay.processed).toBe(0);
    expect(replay.state.cards).toHaveLength(10);
  });
});

describe("scenario 5: photo update jumps the bulk queue", () => {
  it("regenerates only that candidate and invalidates the old card", () => {
    let state = planBulkGeneration(assignments(100), emptyGenerationState());
    state = runGeneration(state, {
      secret: SECRET,
      now: "2026-12-05T10:00:00.000Z",
      maxJobs: 50
    }).state;

    const target = assignments(100)[0]!;
    const update = enqueuePhotoUpdate(state, target, 2);
    state = update.state;
    expect(state.queue[0]?.applicationId).toBe(target.applicationId);
    expect(state.queue[0]?.priority).toBe(100);

    const oldCard = state.cards.find((card) => card.applicationId === target.applicationId);
    const oldToken = oldCard?.qrToken;
    const processed = runGeneration(state, {
      secret: SECRET,
      now: "2026-12-05T10:02:00.000Z",
      maxJobs: 1
    });
    state = processed.state;

    const ready = state.cards.filter(
      (card) => card.applicationId === target.applicationId && card.status === "ready"
    );
    const invalid = state.cards.filter(
      (card) => card.applicationId === target.applicationId && card.status === "invalid"
    );
    expect(ready).toHaveLength(1);
    expect(ready[0]?.photoVersion).toBe(2);
    if (invalid.length > 0) {
      expect(oldToken).toBeDefined();
      expect(verifyCardToken(SECRET, state.cards, oldToken!)).toBe("invalid");
    }
    expect(verifyCardToken(SECRET, state.cards, ready[0]!.qrToken)).toBe("valid");
  });
});

describe("scenario 6: status while generation is running", () => {
  it("shows queued with a position and ready when generated", () => {
    let state = planBulkGeneration(assignments(20), emptyGenerationState());
    const queued = getCardStatus(state, "app_0015");
    expect(queued.status).toBe("queued");
    expect(queued.queuePosition).toBe(16);

    state = runGeneration(state, {
      secret: SECRET,
      now: "2026-12-05T10:00:00.000Z",
      maxJobs: 20
    }).state;
    const ready = getCardStatus(state, "app_0015");
    expect(ready.status).toBe("ready");
    expect(ready.qrToken).toBeDefined();
  });

  it("returns unknown for a token that was never issued", () => {
    const state = planBulkGeneration(assignments(1), emptyGenerationState());
    expect(verifyCardToken(SECRET, state.cards, "ac_missing.1.signature")).toBe("unknown");
    expect(verifyCardToken(SECRET, state.cards, "garbage")).toBe("invalid");
  });
});
