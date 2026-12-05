import { describe, expect, it } from "vitest";
import {
  emptyUploadState,
  markAttendance,
  receiveSheet,
  resolveReview,
  sheetChecksum,
  verifyUploadInvariants,
  type UploadState
} from "../src/uploads.js";
import { seededRng } from "../src/random.js";

describe("invariant 4 under random upload sequences", () => {
  it("never loses or double-counts a sheet", () => {
    const rng = seededRng(991);
    let state: UploadState = emptyUploadState();
    const sheetIds = Array.from({ length: 60 }, (_, index) => `s_${index}`);
    const applications = Array.from({ length: 60 }, (_, index) => `a_${index}`);

    for (let step = 0; step < 600; step += 1) {
      const index = rng.int(0, 59);
      const sheetId = sheetIds[index]!;
      const applicationId = applications[index]!;
      const imageKey = `sheets/${sheetId}.png`;
      const corrupt = rng.bool(0.1);
      const upload = {
        hubId: rng.pick(["hub_1", "hub_2"]),
        batchId: "batch",
        index,
        total: 60,
        sheetId,
        applicationId,
        shiftId: "shift_1",
        imageKey,
        checksum: corrupt ? "sha_bad" : sheetChecksum(sheetId, imageKey),
        receivedAt: new Date(Date.UTC(2026, 11, 5, 23, 0, step)).toISOString(),
        machineReadable: !rng.bool(0.05)
      };
      state = receiveSheet(state, upload).state;

      if (rng.bool(0.05)) {
        state = markAttendance(state, rng.pick(applications), rng.bool(0.7)).state;
      }
      if (rng.bool(0.05) && state.reviewQueue.length > 0) {
        state = resolveReview(state, rng.pick(state.reviewQueue), rng.bool(0.5) ? "accept" : "reject");
      }

      const report = verifyUploadInvariants(state);
      expect(report.ok, `step ${step}: ${report.violations.join("; ")}`).toBe(true);
      const unique = new Set(state.sheets.map((sheet) => sheet.sheetId));
      expect(unique.size).toBe(state.sheets.length);
    }
  });
});
