/**
 * Answer-sheet upload ingestion.
 *
 * A hub uploads a batch in chunks over a poor network. Chunks may arrive out of
 * order, the connection may break halfway, and a batch may be uploaded twice.
 * The registry is keyed by the printed sheet barcode, so a sheet is accepted at
 * most once no matter how many times it is uploaded.
 *
 * A corrupt sheet is quarantined for human review and never blocks the sheets
 * behind it. Attendance can arrive later than the sheet; when it does, a sheet
 * for an absent candidate is flagged rather than scored.
 */

export type SheetStatus =
  | "received"
  | "review"
  | "scored"
  | "flagged_absent"
  | "corrupt";

export interface SheetRecord {
  sheetId: string;
  applicationId: string;
  shiftId: string;
  hubId: string;
  batchId: string;
  imageKey: string;
  checksum: string;
  status: SheetStatus;
  receivedAt: string;
  reviewReason?: "machine_unreadable" | "corrupt" | "attendance_conflict";
  scoredAt?: string;
}

export interface SheetUpload {
  hubId: string;
  batchId: string;
  index: number;
  total: number;
  sheetId: string;
  applicationId: string;
  shiftId: string;
  imageKey: string;
  checksum: string;
  receivedAt: string;
  machineReadable?: boolean;
}

export interface UploadBatch {
  hubId: string;
  batchId: string;
  total: number;
  receivedIndices: number[];
  sheetIds: string[];
  duplicateSheetIds: string[];
  corruptSheetIds: string[];
  startedAt: string;
  completedAt?: string;
}

export interface UploadState {
  batches: UploadBatch[];
  sheets: SheetRecord[];
  reviewQueue: string[];
  absent: string[];
}

export type IngestOutcome =
  | "accepted"
  | "duplicate_sheet"
  | "duplicate_batch"
  | "corrupt"
  | "review"
  | "flagged_absent"
  | "out_of_range";

export interface IngestResult {
  state: UploadState;
  outcome: IngestOutcome;
  sheet?: SheetRecord;
  missingIndices: number[];
}

export function emptyUploadState(): UploadState {
  return { batches: [], sheets: [], reviewQueue: [], absent: [] };
}

/** Stable checksum used by the hub simulator and the ingest validator. */
export function sheetChecksum(sheetId: string, imageKey: string): string {
  let hash = 2166136261;
  for (const character of `${sheetId}|${imageKey}`) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `sha-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function findBatch(
  state: UploadState,
  hubId: string,
  batchId: string
): UploadBatch | undefined {
  return state.batches.find(
    (batch) => batch.hubId === hubId && batch.batchId === batchId
  );
}

function missingIndices(batch: UploadBatch): number[] {
  const received = new Set(batch.receivedIndices);
  const missing: number[] = [];
  for (let index = 0; index < batch.total; index += 1) {
    if (!received.has(index)) {
      missing.push(index);
    }
  }
  return missing;
}

export function batchStatus(state: UploadState, hubId: string, batchId: string): {
  total: number;
  received: number;
  missingIndices: number[];
  duplicates: number;
  corrupt: number;
  complete: boolean;
} {
  const batch = findBatch(state, hubId, batchId);
  if (!batch) {
    return {
      total: 0,
      received: 0,
      missingIndices: [],
      duplicates: 0,
      corrupt: 0,
      complete: false
    };
  }
  return {
    total: batch.total,
    received: batch.receivedIndices.length,
    missingIndices: missingIndices(batch),
    duplicates: batch.duplicateSheetIds.length,
    corrupt: batch.corruptSheetIds.length,
    complete: missingIndices(batch).length === 0
  };
}

export function receiveSheet(state: UploadState, upload: SheetUpload): IngestResult {
  if (
    !Number.isInteger(upload.index) ||
    upload.index < 0 ||
    upload.total <= 0 ||
    upload.index >= upload.total
  ) {
    return { state, outcome: "out_of_range", missingIndices: [] };
  }

  let working: UploadState = {
    ...state,
    batches: [...state.batches],
    sheets: [...state.sheets],
    reviewQueue: [...state.reviewQueue]
  };

  let batch = findBatch(working, upload.hubId, upload.batchId);
  if (!batch) {
    batch = {
      hubId: upload.hubId,
      batchId: upload.batchId,
      total: upload.total,
      receivedIndices: [],
      sheetIds: [],
      duplicateSheetIds: [],
      corruptSheetIds: [],
      startedAt: upload.receivedAt
    };
    working.batches.push(batch);
  } else if (batch.total !== upload.total) {
    throw new Error(
      `Batch ${upload.hubId}/${upload.batchId} changed total from ${batch.total} to ${upload.total}`
    );
  }

  const batchIndex = working.batches.indexOf(batch);
  const updatedBatch: UploadBatch = {
    ...batch,
    receivedIndices: [...batch.receivedIndices],
    sheetIds: [...batch.sheetIds],
    duplicateSheetIds: [...batch.duplicateSheetIds],
    corruptSheetIds: [...batch.corruptSheetIds]
  };

  const existing = working.sheets.find((sheet) => sheet.sheetId === upload.sheetId);
  if (existing) {
    updatedBatch.duplicateSheetIds.push(upload.sheetId);
    if (!updatedBatch.receivedIndices.includes(upload.index)) {
      updatedBatch.receivedIndices.push(upload.index);
    }
    working.batches[batchIndex] = updatedBatch;
    return {
      state: working,
      outcome: "duplicate_sheet",
      sheet: existing,
      missingIndices: missingIndices(updatedBatch)
    };
  }

  const expected = sheetChecksum(upload.sheetId, upload.imageKey);
  const checksumOk = upload.checksum === expected;
  const looksCorrupt =
    upload.imageKey.toLowerCase().includes("corrupt") ||
    upload.machineReadable === false;

  if (!checksumOk) {
    const corrupt: SheetRecord = {
      sheetId: upload.sheetId,
      applicationId: upload.applicationId,
      shiftId: upload.shiftId,
      hubId: upload.hubId,
      batchId: upload.batchId,
      imageKey: upload.imageKey,
      checksum: upload.checksum,
      status: "corrupt",
      receivedAt: upload.receivedAt,
      reviewReason: "corrupt"
    };
    updatedBatch.receivedIndices.push(upload.index);
    updatedBatch.sheetIds.push(upload.sheetId);
    updatedBatch.corruptSheetIds.push(upload.sheetId);
    working.sheets.push(corrupt);
    working.reviewQueue.push(upload.sheetId);
    working.batches[batchIndex] = updatedBatch;
    return {
      state: working,
      outcome: "corrupt",
      sheet: corrupt,
      missingIndices: missingIndices(updatedBatch)
    };
  }

  const isAbsent = working.absent.includes(upload.applicationId);
  const status: SheetStatus = isAbsent
    ? "flagged_absent"
    : looksCorrupt
      ? "review"
      : "received";
  const sheet: SheetRecord = {
    sheetId: upload.sheetId,
    applicationId: upload.applicationId,
    shiftId: upload.shiftId,
    hubId: upload.hubId,
    batchId: upload.batchId,
    imageKey: upload.imageKey,
    checksum: upload.checksum,
    status,
    receivedAt: upload.receivedAt,
    ...(looksCorrupt ? { reviewReason: "machine_unreadable" as const } : {})
  };

  updatedBatch.receivedIndices.push(upload.index);
  updatedBatch.sheetIds.push(upload.sheetId);
  working.sheets.push(sheet);
  if (status === "review") {
    working.reviewQueue.push(upload.sheetId);
  }
  working.batches[batchIndex] = updatedBatch;

  const missing = missingIndices(updatedBatch);
  if (missing.length === 0 && !updatedBatch.completedAt) {
    updatedBatch.completedAt = upload.receivedAt;
    working.batches[batchIndex] = updatedBatch;
  }

  return {
    state: working,
    outcome: status === "flagged_absent" ? "flagged_absent" : status === "review" ? "review" : "accepted",
    sheet,
    missingIndices: missing
  };
}

export function markAttendance(
  state: UploadState,
  applicationId: string,
  present: boolean
): { state: UploadState; affectedSheet?: SheetRecord } {
  const absent = new Set(state.absent);
  if (present) {
    absent.delete(applicationId);
  } else {
    absent.add(applicationId);
  }
  const sheets = state.sheets.map((sheet) => {
    if (sheet.applicationId !== applicationId) {
      return sheet;
    }
    if (!present) {
      return {
        ...sheet,
        status: "flagged_absent" as const,
        reviewReason: "attendance_conflict" as const
      };
    }
    if (sheet.status === "flagged_absent") {
      return { ...sheet, status: "received" as const, reviewReason: undefined };
    }
    return sheet;
  });
  return {
    state: {
      ...state,
      absent: [...absent],
      sheets,
      reviewQueue: state.reviewQueue.filter(
        (sheetId) => sheets.find((sheet) => sheet.sheetId === sheetId)?.status === "review"
      )
    },
    affectedSheet: sheets.find((sheet) => sheet.applicationId === applicationId)
  };
}

export function resolveReview(
  state: UploadState,
  sheetId: string,
  decision: "accept" | "reject"
): UploadState {
  return {
    ...state,
    sheets: state.sheets.map((sheet) =>
      sheet.sheetId === sheetId
        ? decision === "accept"
          ? { ...sheet, status: "received" as const, reviewReason: undefined }
          : { ...sheet, status: "corrupt" as const }
        : sheet
    ),
    reviewQueue: state.reviewQueue.filter((id) => id !== sheetId)
  };
}

export function markScored(
  state: UploadState,
  sheetId: string,
  scoredAt: string
): UploadState {
  return {
    ...state,
    sheets: state.sheets.map((sheet) =>
      sheet.sheetId === sheetId && sheet.status === "received"
        ? { ...sheet, status: "scored" as const, scoredAt }
        : sheet
    )
  };
}

export function verifyUploadInvariants(state: UploadState): {
  ok: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const sheet of state.sheets) {
    if (seen.has(sheet.sheetId)) {
      violations.push(`sheet ${sheet.sheetId} was ingested more than once`);
    }
    seen.add(sheet.sheetId);
  }
  for (const batch of state.batches) {
    const missing = missingIndices(batch);
    if (batch.completedAt && missing.length > 0) {
      violations.push(
        `batch ${batch.hubId}/${batch.batchId} completed with ${missing.length} missing chunks`
      );
    }
    for (const sheetId of batch.sheetIds) {
      if (!seen.has(sheetId)) {
        violations.push(`batch ${batch.batchId} references unknown sheet ${sheetId}`);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}
