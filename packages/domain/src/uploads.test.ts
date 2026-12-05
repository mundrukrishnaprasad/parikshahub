import { describe, expect, it } from "vitest";
import {
  batchStatus,
  emptyUploadState,
  markAttendance,
  receiveSheet,
  resolveReview,
  sheetChecksum,
  verifyUploadInvariants,
  type SheetUpload,
  type UploadState
} from "../src/uploads.js";

function upload(index: number, overrides: Partial<SheetUpload> = {}): SheetUpload {
  const sheetId = `sheet_${String(index).padStart(4, "0")}`;
  const imageKey = `sheets/${sheetId}.png`;
  return {
    hubId: "hub-1",
    batchId: "batch-1",
    index,
    total: 50,
    sheetId,
    applicationId: `app_${String(index).padStart(4, "0")}`,
    shiftId: "shift-1",
    imageKey,
    checksum: sheetChecksum(sheetId, imageKey),
    receivedAt: "2026-12-05T23:00:00.000Z",
    ...overrides
  };
}

function ingestRange(
  state: UploadState,
  from: number,
  to: number,
  overrides: (index: number) => Partial<SheetUpload> = () => ({})
): UploadState {
  let working = state;
  for (let index = from; index < to; index += 1) {
    working = receiveSheet(working, upload(index, overrides(index))).state;
  }
  return working;
}

describe("scenario 7: broken upload resumes, duplicate batch is deduplicated", () => {
  it("accepts a resumed batch and reports the missing chunks", () => {
    let state = ingestRange(emptyUploadState(), 0, 25);
    const partial = batchStatus(state, "hub-1", "batch-1");
    expect(partial.received).toBe(25);
    expect(partial.missingIndices).toHaveLength(25);
    expect(partial.complete).toBe(false);

    state = ingestRange(state, 25, 50);
    const complete = batchStatus(state, "hub-1", "batch-1");
    expect(complete.complete).toBe(true);
    expect(state.sheets).toHaveLength(50);
    expect(verifyUploadInvariants(state).ok).toBe(true);
  });

  it("accepts out-of-order chunks", () => {
    let state = emptyUploadState();
    for (const index of [10, 2, 49, 0, 25]) {
      state = receiveSheet(state, upload(index)).state;
    }
    expect(batchStatus(state, "hub-1", "batch-1").received).toBe(5);
    expect(state.sheets).toHaveLength(5);
  });

  it("deduplicates a batch uploaded twice by another hub", () => {
    let state = ingestRange(emptyUploadState(), 0, 50);
    for (let index = 0; index < 50; index += 1) {
      const result = receiveSheet(
        state,
        upload(index, { hubId: "hub-2", batchId: "batch-2" })
      );
      state = result.state;
      expect(result.outcome).toBe("duplicate_sheet");
    }
    expect(state.sheets).toHaveLength(50);
    const second = batchStatus(state, "hub-2", "batch-2");
    expect(second.duplicates).toBe(50);
    expect(verifyUploadInvariants(state).ok).toBe(true);
  });
});

describe("scenario 8: machine-unreadable sheets go to review", () => {
  it("does not block the rest of the batch", () => {
    let state = ingestRange(emptyUploadState(), 0, 50, (index) =>
      index % 10 === 0 ? { machineReadable: false } : {}
    );
    expect(state.reviewQueue).toHaveLength(5);
    expect(state.sheets.filter((sheet) => sheet.status === "received")).toHaveLength(45);
    expect(verifyUploadInvariants(state).ok).toBe(true);

    state = resolveReview(state, "sheet_0000", "accept");
    expect(state.reviewQueue).toHaveLength(4);
    expect(state.sheets.find((sheet) => sheet.sheetId === "sheet_0000")?.status).toBe(
      "received"
    );
  });
});

describe("scenario 15: late attendance flags an absent candidate", () => {
  it("flags a sheet and unflags it when attendance is corrected", () => {
    let state = ingestRange(emptyUploadState(), 0, 10);
    state = markAttendance(state, "app_0003", false).state;
    const flagged = state.sheets.find((sheet) => sheet.sheetId === "sheet_0003");
    expect(flagged?.status).toBe("flagged_absent");

    state = markAttendance(state, "app_0003", true).state;
    expect(state.sheets.find((sheet) => sheet.sheetId === "sheet_0003")?.status).toBe(
      "received"
    );
  });
});

describe("scenario 16: corrupt sheet is quarantined without blocking", () => {
  it("continues ingesting after a checksum failure", () => {
    let state = emptyUploadState();
    const bad = receiveSheet(
      state,
      upload(0, { checksum: "sha-deadbeef" })
    );
    expect(bad.outcome).toBe("corrupt");
    state = bad.state;
    expect(state.reviewQueue).toContain("sheet_0000");

    const good = receiveSheet(state, upload(1));
    expect(good.outcome).toBe("accepted");
    state = good.state;
    expect(state.sheets).toHaveLength(2);
    expect(verifyUploadInvariants(state).ok).toBe(true);
  });
});
