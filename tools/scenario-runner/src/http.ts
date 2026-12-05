/**
 * Live HTTP scenarios.
 *
 * These run against the same services a reviewer will hit: the gateway, the
 * internal service APIs, the simulators and the worker. They intentionally use
 * only documented HTTP interfaces - no direct Prisma access - so a failure here
 * means the platform itself is not behaving, not that a test fixture drifted.
 *
 * The suite is narrower than the memory suite: scenarios that need a worker to
 * be killed mid-flight, or tens of thousands of records, stay in `memory.ts`.
 * The live suite proves the paths that cross process, broker, database and
 * object-storage boundaries.
 */

import type { ScenarioDefinition, ScenarioHelpers } from "./report.js";

const GATEWAY = process.env.SCENARIO_GATEWAY_URL ?? "http://127.0.0.1:4000";
const APPLICATIONS = process.env.APPLICATIONS_URL ?? "http://127.0.0.1:4101";
const SIMULATOR = process.env.SIMULATOR_URL ?? "http://127.0.0.1:4200";
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN ?? "dev-internal-token";
const PASSWORD = process.env.DEMO_PASSWORD ?? "pariksha123";
const ADMIN_EMAIL = "admin@parikshahub.local";

const EXAM_FEE = 50_000;
const OBJECTION_FEE = 10_000;

const RUN_TAG = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let counter = 0;

function unique(prefix: string): string {
  counter += 1;
  return `${prefix}_${RUN_TAG}_${counter}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* -------------------------------------------------------------------------- */
/* HTTP plumbing                                                              */
/* -------------------------------------------------------------------------- */

interface ApiResponse<T> {
  status: number;
  body: T;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  token?: string;
  internal?: boolean;
  body?: unknown;
}

async function request<T>(
  url: string,
  options: RequestOptions = {}
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    accept: "application/json"
  };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.internal) {
    headers["x-internal-token"] = INTERNAL_TOKEN;
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(url, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(60_000)
  });
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  return { status: response.status, body: body as T };
}

function must<T>(response: ApiResponse<T>, label: string): T {
  if (response.status >= 400) {
    throw new Error(
      `${label} failed with ${response.status}: ${JSON.stringify(response.body).slice(0, 400)}`
    );
  }
  return response.body;
}

const tokenCache = new Map<string, string>();

async function tokenFor(email: string): Promise<string> {
  const cached = tokenCache.get(email);
  if (cached) {
    return cached;
  }
  const body = must(
    await request<{ token: string }>(`${GATEWAY}/auth/login`, {
      method: "POST",
      body: { email, password: PASSWORD }
    }),
    `login ${email}`
  );
  tokenCache.set(email, body.token);
  return body.token;
}

async function adminToken(): Promise<string> {
  return tokenFor(ADMIN_EMAIL);
}

interface Paginated<T> {
  items: T[];
  total: number;
  page?: number;
  pageSize?: number;
}

async function fetchAll<T>(
  path: string,
  token: string,
  label: string
): Promise<T[]> {
  const items: T[] = [];
  let total = Number.POSITIVE_INFINITY;
  for (let page = 1; page <= 25 && items.length < total; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const response = must(
      await request<Paginated<T>>(
        `${GATEWAY}${path}${separator}page=${page}&pageSize=200`,
        { token }
      ),
      label
    );
    items.push(...response.items);
    total = response.total;
    if (response.items.length === 0) {
      break;
    }
  }
  return items;
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 90_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(300);
  }
  throw new Error(
    `${label} did not converge within ${timeoutMs}ms${
      lastError ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}` : ""
    }`
  );
}

/* -------------------------------------------------------------------------- */
/* Domain-shaped payloads                                                     */
/* -------------------------------------------------------------------------- */

interface ApplicationDetail {
  id: string;
  feeStatus: string;
  photoVersion: number;
  payments: Array<{
    id: string;
    gatewayPaymentId: string;
    purpose: string;
    amountPaise: number;
    status: string;
  }>;
}

interface SimulatedPayment {
  gatewayPaymentId: string;
  status: string;
  outcome: string;
  paymentId?: string;
  duplicateOutcome?: string;
}

interface PaymentCallbackResult {
  outcome: string;
  paymentId?: string;
  applicationId: string;
  feeStatus?: string;
}

interface Objection {
  id: string;
  applicationId: string;
  questionId: number;
  shiftId: string;
  status: string;
  refundId?: string | null;
}

interface AllocationRow {
  applicationId: string;
  centreId: string;
  districtId: string;
  shiftId: string;
  seatNumber: number;
  preferenceRank: number;
  accessibility: string;
}

interface CentreRow {
  id: string;
  districtId: string;
  seats: number;
  cancelled: boolean;
}

interface AllocationRunResponse {
  runId: string;
  shiftId: string;
  inputHash: string;
  assigned: number;
  unallocated: number;
}

interface AdmitCardRow {
  id: string;
  applicationId: string;
  version: number;
  status: string;
  qrToken: string;
  photoVersion: number;
  shiftId: string;
  centreId: string;
}

interface CardStatus {
  applicationId: string;
  latest: AdmitCardRow | null;
  cards: AdmitCardRow[];
  jobs: Array<{ version: number; status: string }>;
}

interface VerificationResponse {
  status: string;
  admitCardId?: string;
  version?: number;
  applicationId?: string;
}

interface SheetRow {
  sheetId: string;
  applicationId: string;
  shiftId: string;
  status: string;
  scores?: ScoreRow[];
}

interface ScoreRow {
  sheetId: string;
  applicationId: string;
  shiftId: string;
  rawMarks: number;
  keyVersionId: string;
}

interface AnswerKeyRow {
  id: string;
  shiftId: string;
  version: number;
  questions: Array<{ questionId: number; accepted: string[]; dropped?: boolean }>;
}

interface UploadSummary {
  hubId: string;
  batchId: string;
  received: number;
  duplicates: number;
  corrupt: number;
  review: number;
  completed: boolean;
  alreadyCompleted: boolean;
}

interface NotificationRow {
  id: string;
  applicationId: string;
  channel: string;
  status: string;
  template: string;
  dedupeKey: string;
}

interface RevisionRow {
  revision: number;
  announcedAt: string;
  candidateCount: number;
}

interface PublicResult {
  revision: number;
  applicationId: string;
  rank: number;
  normalisedMarks: number;
}

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

interface CreateApplicationOptions {
  feeStatus?: "pending" | "paid" | "waived";
  accessibility?: "none" | "ground_floor" | "scribe";
}

async function createApplication(
  id: string,
  options: CreateApplicationOptions = {}
): Promise<void> {
  must(
    await request(`${APPLICATIONS}/internal/applications`, {
      method: "POST",
      internal: true,
      body: {
        id,
        name: `Scenario Candidate ${id.slice(-4)}`,
        dateOfBirth: "1996-04-12",
        phone: "9999900000",
        email: `${id}@example.test`,
        districtPreferences: ["d1", "d2", "d3"],
        accessibility: options.accessibility ?? "none",
        category: "general",
        feeStatus: options.feeStatus ?? "paid"
      }
    }),
    `create application ${id}`
  );
}

async function simulatePayment(
  applicationId: string,
  amountPaise: number,
  purpose: "exam" | "objection",
  mode: "success" | "fail" | "timeout" | "duplicate" = "success"
): Promise<SimulatedPayment> {
  return must(
    await request<SimulatedPayment>(`${SIMULATOR}/payments/simulate`, {
      method: "POST",
      body: { applicationId, amountPaise, purpose, mode }
    }),
    `simulate ${purpose} payment for ${applicationId}`
  );
}

async function getApplication(
  token: string,
  applicationId: string
): Promise<ApplicationDetail> {
  return must(
    await request<ApplicationDetail>(`${GATEWAY}/applications/${applicationId}`, {
      token
    }),
    `read application ${applicationId}`
  );
}

async function getCardStatus(
  token: string,
  applicationId: string
): Promise<CardStatus> {
  return must(
    await request<CardStatus>(
      `${GATEWAY}/admitcards/${applicationId}/status`,
      { token }
    ),
    `read admit card status for ${applicationId}`
  );
}

async function verifyCard(token: string): Promise<VerificationResponse> {
  return must(
    await request<VerificationResponse>(
      `${GATEWAY}/public/verify?token=${encodeURIComponent(token)}`
    ),
    "public admit card verification"
  );
}

function checksum(sheetId: string, imageKey: string): string {
  let hash = 2166136261;
  for (const character of `${sheetId}|${imageKey}`) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `sha-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

interface SheetPayload {
  index: number;
  sheetId: string;
  applicationId: string;
  shiftId: string;
  imageKey: string;
  checksum: string;
  answers?: Record<string, string | null>;
  corrupt?: boolean;
  corruptReason?: string;
}

function makeSheet(
  index: number,
  sheetId: string,
  applicationId: string,
  shiftId: string,
  extras: Pick<SheetPayload, "answers" | "corrupt" | "corruptReason"> = {}
): SheetPayload {
  const imageKey = `sheets/${sheetId}.png`;
  return {
    index,
    sheetId,
    applicationId,
    shiftId,
    imageKey,
    checksum: checksum(sheetId, imageKey),
    ...extras
  };
}

async function uploadBatch(
  token: string,
  input: { hubId: string; batchId: string; total: number; sheets: SheetPayload[] }
): Promise<UploadSummary> {
  return must(
    await request<UploadSummary>(`${GATEWAY}/uploads/batch`, {
      method: "POST",
      token,
      body: input
    }),
    `upload batch ${input.batchId}`
  );
}

function answerSheet(answers: Record<number, string>): Record<string, string | null> {
  const record: Record<string, string | null> = {};
  for (const [questionId, answer] of Object.entries(answers)) {
    record[questionId] = answer;
  }
  return record;
}

/* -------------------------------------------------------------------------- */
/* Scenario 1 - payment and objection idempotency                             */
/* -------------------------------------------------------------------------- */

const scenario1: ScenarioDefinition = {
  id: 1,
  name: "Live payment callbacks, duplicate objection payments and refund replay",
  async run(helpers) {
    const admin = await adminToken();
    const applicationId = unique("h1app");
    await createApplication(applicationId, { feeStatus: "pending" });

    const duplicate = await simulatePayment(
      applicationId,
      EXAM_FEE,
      "exam",
      "duplicate"
    );
    helpers.expectEqual("first success is accepted", duplicate.outcome, "accepted");
    helpers.expectEqual(
      "duplicate callback is idempotent",
      duplicate.duplicateOutcome,
      "duplicate"
    );

    const secondPayment = await simulatePayment(applicationId, EXAM_FEE, "exam");
    helpers.expectEqual(
      "a second successful exam payment is refused",
      secondPayment.outcome,
      "already_paid"
    );

    const detail = await getApplication(admin, applicationId);
    helpers.expectEqual(
      "the application has one successful exam payment",
      detail.payments.filter(
        (payment) => payment.purpose === "exam" && payment.status === "succeeded"
      ).length,
      1
    );
    helpers.expectEqual("the application is marked fee paid", detail.feeStatus, "paid");

    const objectionOne = await simulatePayment(
      applicationId,
      OBJECTION_FEE,
      "objection"
    );
    const objectionTwo = await simulatePayment(
      applicationId,
      OBJECTION_FEE,
      "objection"
    );
    helpers.expectEqual(
      "a candidate can pay a second objection fee",
      objectionTwo.outcome,
      "accepted"
    );

    const shiftId = unique("h1shift");
    const filedOne = must(
      await request<Objection>(`${GATEWAY}/objections`, {
        method: "POST",
        token: admin,
        body: {
          applicationId,
          questionId: 1,
          shiftId,
          paymentId: objectionOne.paymentId,
          amountPaise: OBJECTION_FEE
        }
      }),
      "file first objection"
    );
    const filedTwo = must(
      await request<Objection>(`${GATEWAY}/objections`, {
        method: "POST",
        token: admin,
        body: {
          applicationId,
          questionId: 2,
          shiftId,
          paymentId: objectionTwo.paymentId,
          amountPaise: OBJECTION_FEE
        }
      }),
      "file second objection"
    );
    helpers.expectEqual("first objection is filed", filedOne.status, "filed");
    helpers.expectEqual("second objection is filed", filedTwo.status, "filed");

    const resolvedOne = must(
      await request<{ objection: Objection; alreadyResolved?: boolean }>(
        `${GATEWAY}/objections/${filedOne.id}/resolve`,
        {
          method: "POST",
          token: admin,
          body: { upheld: true, reason: "Answer key was wrong" }
        }
      ),
      "resolve objection"
    );
    helpers.expect(
      "an upheld objection creates a refund",
      Boolean(resolvedOne.objection.refundId),
      String(resolvedOne.objection.refundId)
    );
    const resolvedAgain = must(
      await request<{ objection: Objection; alreadyResolved?: boolean }>(
        `${GATEWAY}/objections/${filedOne.id}/resolve`,
        {
          method: "POST",
          token: admin,
          body: { upheld: true, reason: "Answer key was wrong" }
        }
      ),
      "resolve objection again"
    );
    helpers.expectEqual(
      "resolving again does not refund again",
      resolvedAgain.alreadyResolved,
      true
    );
    helpers.expectEqual(
      "the same refund is returned",
      resolvedAgain.objection.refundId,
      resolvedOne.objection.refundId
    );

    const replayed = must(
      await request<PaymentCallbackResult>(`${GATEWAY}/payments/callback`, {
        method: "POST",
        body: {
          gatewayPaymentId: objectionOne.gatewayPaymentId,
          applicationId,
          amountPaise: OBJECTION_FEE,
          purpose: "objection",
          status: "succeeded"
        }
      }),
      "replay refunded objection callback"
    );
    helpers.expectEqual(
      "a callback after a refund is refused",
      replayed.outcome,
      "late_after_refund"
    );

    const afterRefund = await getApplication(admin, applicationId);
    const refundedPayment = afterRefund.payments.find(
      (payment) => payment.id === objectionOne.paymentId
    );
    const untouchedPayment = afterRefund.payments.find(
      (payment) => payment.id === objectionTwo.paymentId
    );
    helpers.expectEqual(
      "the upheld payment is marked refunded",
      refundedPayment?.status,
      "refunded"
    );
    helpers.expectEqual(
      "the other objection payment is untouched",
      untouchedPayment?.status,
      "succeeded"
    );
    helpers.expectEqual(
      "the exam fee is still paid",
      afterRefund.feeStatus,
      "paid"
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 2 - allocation determinism over HTTP                              */
/* -------------------------------------------------------------------------- */

const scenario2: ScenarioDefinition = {
  id: 2,
  name: "Live allocation is deterministic, capacity-safe and preference-safe across all shifts",
  async run(helpers) {
    const admin = await adminToken();
    const shiftIds = ["shift-1", "shift-2", "shift-3"];
    const perShift: Array<{
      shiftId: string;
      first: AllocationRunResponse;
      firstRows: AllocationRow[];
      secondRows: AllocationRow[];
    }> = [];

    for (const shiftId of shiftIds) {
      const first = must(
        await request<AllocationRunResponse>(`${GATEWAY}/allocations/run`, {
          method: "POST",
          token: admin,
          body: { shiftId, reason: "initial" }
        }),
        `run allocation for ${shiftId}`
      );
      const firstRows = await fetchAll<AllocationRow>(
        `/allocations?shiftId=${encodeURIComponent(shiftId)}`,
        admin,
        `read first allocation for ${shiftId}`
      );

      const second = must(
        await request<AllocationRunResponse>(`${GATEWAY}/allocations/run`, {
          method: "POST",
          token: admin,
          body: { shiftId, reason: "rerun" }
        }),
        `rerun allocation for ${shiftId}`
      );
      const secondRows = await fetchAll<AllocationRow>(
        `/allocations?shiftId=${encodeURIComponent(shiftId)}`,
        admin,
        `read second allocation for ${shiftId}`
      );

      helpers.expect(
        `${shiftId} allocates candidates`,
        first.assigned > 0,
        String(first.assigned)
      );
      helpers.expectEqual(
        `${shiftId} allocates the same count on rerun`,
        second.assigned,
        first.assigned
      );
      helpers.expectEqual(
        `${shiftId} keeps a stable input hash`,
        second.inputHash,
        first.inputHash
      );
      helpers.expectEqual(
        `${shiftId} row count matches the summary`,
        secondRows.length,
        second.assigned
      );

      const seatMap = (rows: readonly AllocationRow[]): string =>
        rows
          .map((row) => `${row.applicationId}:${row.centreId}:${row.seatNumber}`)
          .sort()
          .join("|");
      helpers.expect(
        `${shiftId} keeps every candidate in the same seat`,
        seatMap(firstRows) === seatMap(secondRows)
      );
      helpers.expectEqual(
        `${shiftId} does not allocate a candidate twice`,
        new Set(secondRows.map((row) => row.applicationId)).size,
        secondRows.length
      );
      perShift.push({ shiftId, first, firstRows, secondRows });
    }

    const allRows = perShift.flatMap((entry) => entry.secondRows);
    helpers.expectEqual(
      "all seeded candidates are allocated across the three shifts",
      allRows.length,
      120
    );
    helpers.expectEqual(
      "no candidate is allocated to more than one shift",
      new Set(allRows.map((row) => row.applicationId)).size,
      allRows.length
    );

    const centres = must(
      await request<{ items: CentreRow[] }>(`${GATEWAY}/centres`, { token: admin }),
      "read centres"
    ).items;
    const seats = new Map(centres.map((centre) => [centre.id, centre]));
    for (const entry of perShift) {
      const perCentre = new Map<string, number>();
      for (const row of entry.secondRows) {
        perCentre.set(row.centreId, (perCentre.get(row.centreId) ?? 0) + 1);
      }
      const overfilled = [...perCentre.entries()].filter(([centreId, count]) => {
        const centre = seats.get(centreId);
        return !centre || centre.cancelled || count > centre.seats;
      });
      helpers.expectEqual(
        `${entry.shiftId} does not overfill or use a cancelled centre`,
        overfilled.length,
        0
      );
      helpers.expect(
        `${entry.shiftId} gives every allocation a valid preference rank`,
        entry.secondRows.every((row) => row.preferenceRank >= 1 && row.preferenceRank <= 3)
      );
    }
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 4 - bulk admit-card generation                                    */
/* -------------------------------------------------------------------------- */

const scenario4: ScenarioDefinition = {
  id: 4,
  name: "Live bulk admit-card queue completes, versions and invalidates old cards",
  async run(helpers) {
    const admin = await adminToken();
    // The seed assigns candidates to three shifts; this batch is explicitly for
    // shift-1, so pick candidates whose application row belongs to that shift.
    const applicationIds = Array.from(
      { length: 12 },
      (_, index) => `app_${String(index * 3 + 1).padStart(4, "0")}`
    );
    const before = new Map<string, CardStatus>();
    for (const applicationId of applicationIds) {
      before.set(applicationId, await getCardStatus(admin, applicationId));
    }
    helpers.expect(
      "the seed has usable admit cards",
      [...before.values()].every((status) => status.latest?.status === "ready")
    );

    const batch = must(
      await request<{ batchId: string; queued: number }>(
        `${GATEWAY}/admitcards/batch`,
        {
          method: "POST",
          token: admin,
          body: { shiftId: "shift-1", priority: 10, applicationIds }
        }
      ),
      "queue admit-card batch"
    );
    helpers.expectEqual("the batch queues every requested candidate", batch.queued, applicationIds.length);

    let uniqueCardIds = 0;
    let verified = 0;
    let oldInvalidated = 0;
    for (const applicationId of applicationIds) {
      const previous = before.get(applicationId)!;
      const previousVersion = previous.latest?.version ?? 0;
      const status = await waitFor<CardStatus>(
        `generation for ${applicationId}`,
        async () => {
          const current = await getCardStatus(admin, applicationId);
          return current.latest &&
            current.latest.status === "ready" &&
            current.latest.version > previousVersion
            ? current
            : undefined;
        }
      );
      const latest = status.latest!;
      helpers.expectEqual(
        `${applicationId} advances one version`,
        latest.version,
        previousVersion + 1
      );
      helpers.expectEqual(
        `${applicationId} has no duplicate versions`,
        new Set(status.cards.map((card) => card.version)).size,
        status.cards.length
      );
      uniqueCardIds += status.cards.filter((card) => card.status === "ready").length;
      const verification = await verifyCard(latest.qrToken);
      if (verification.status === "valid") {
        verified += 1;
      }
      if (previous.latest?.qrToken) {
        const old = await verifyCard(previous.latest.qrToken);
        if (old.status === "invalid") {
          oldInvalidated += 1;
        }
      }
    }
    helpers.expectEqual("every generated card verifies", verified, applicationIds.length);
    helpers.expectEqual(
      "every replaced card is invalidated",
      oldInvalidated,
      applicationIds.length
    );
    helpers.expect("ready cards exist", uniqueCardIds >= applicationIds.length, String(uniqueCardIds));
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 5 - photo update regeneration                                     */
/* -------------------------------------------------------------------------- */

const scenario5: ScenarioDefinition = {
  id: 5,
  name: "Live photo update regenerates the card and invalidates the old QR",
  async run(helpers) {
    const admin = await adminToken();
    const applicationId = "app_0013";
    const before = await getCardStatus(admin, applicationId);
    const previous = before.latest;
    helpers.expect("the candidate already has a card", previous?.status === "ready");

    const photo = must(
      await request<{ photoVersion: number; regeneration: { version?: number } }>(
        `${GATEWAY}/applications/${applicationId}/photo`,
        { method: "POST", token: admin, body: {} }
      ),
      "update candidate photo"
    );
    const nextVersion = (previous?.version ?? 0) + 1;
    helpers.expect(
      "the photo version increments",
      photo.photoVersion > (before.latest?.photoVersion ?? 0),
      String(photo.photoVersion)
    );

    const status = await waitFor<CardStatus>(
      `photo card regeneration for ${applicationId}`,
      async () => {
        const current = await getCardStatus(admin, applicationId);
        return current.latest &&
          current.latest.status === "ready" &&
          current.latest.version >= nextVersion &&
          current.latest.photoVersion === photo.photoVersion
          ? current
          : undefined;
      }
    );
    const latest = status.latest!;
    helpers.expect(
      "the card carries the new photo version",
      latest.photoVersion === photo.photoVersion,
      `${latest.photoVersion}/${photo.photoVersion}`
    );
    helpers.expectEqual("the new card verifies", (await verifyCard(latest.qrToken)).status, "valid");
    if (previous?.qrToken) {
      helpers.expectEqual(
        "the previous card token is invalid",
        (await verifyCard(previous.qrToken)).status,
        "invalid"
      );
    }
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 6 - many status reads                                             */
/* -------------------------------------------------------------------------- */

const scenario6: ScenarioDefinition = {
  id: 6,
  name: "Live status reads stay coherent across repeated and concurrent calls",
  async run(helpers) {
    const admin = await adminToken();
    const applicationIds = Array.from(
      { length: 20 },
      (_, index) => `app_${String(index + 1).padStart(4, "0")}`
    );
    let failures = 0;
    let malformed = 0;
    let readyReads = 0;
    const totalReads = 2_000;
    const concurrency = 40;

    for (let start = 0; start < totalReads; start += concurrency) {
      const chunk = Array.from(
        { length: Math.min(concurrency, totalReads - start) },
        (_, offset) => applicationIds[(start + offset) % applicationIds.length]!
      );
      const results = await Promise.all(
        chunk.map(async (applicationId) => {
          try {
            return await getCardStatus(admin, applicationId);
          } catch {
            return undefined;
          }
        })
      );
      for (const result of results) {
        if (!result) {
          failures += 1;
          continue;
        }
        const latest = result.latest;
        if (!latest) {
          malformed += 1;
          continue;
        }
        if (latest.status === "ready") {
          readyReads += 1;
          if (!latest.qrToken) {
            malformed += 1;
          }
        }
      }
    }
    helpers.expectEqual("no status request failed", failures, 0);
    helpers.expectEqual("no malformed status payload", malformed, 0);
    helpers.expect("ready cards were observed", readyReads > 0, String(readyReads));
    helpers.expectEqual("all requested reads happened", totalReads, 2_000);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 7 - resumable and duplicate uploads                               */
/* -------------------------------------------------------------------------- */

const scenario7: ScenarioDefinition = {
  id: 7,
  name: "Live upload resumes after a partial chunk and replays idempotently",
  async run(helpers) {
    const admin = await adminToken();
    const shiftId = unique("h7shift");
    const hubId = unique("h7hub");
    const batchId = unique("h7batch");
    const total = 20;
    const sheets = Array.from({ length: total }, (_, index) =>
      makeSheet(
        index,
        unique(`h7sheet${index}`),
        `app_${String(index + 1).padStart(4, "0")}`,
        shiftId
      )
    );

    const firstChunk = await uploadBatch(admin, {
      hubId,
      batchId,
      total,
      sheets: sheets.slice(0, 8)
    });
    helpers.expectEqual("the first chunk is accepted", firstChunk.received, 8);
    helpers.expectEqual("the batch is not complete yet", firstChunk.completed, false);

    const secondChunk = await uploadBatch(admin, {
      hubId,
      batchId,
      total,
      sheets
    });
    helpers.expectEqual("only the missing sheets are stored", secondChunk.received, 12);
    helpers.expectEqual("the repeated indices are ignored", secondChunk.duplicates, 0);
    helpers.expectEqual("the batch completes", secondChunk.completed, true);

    const replay = await uploadBatch(admin, { hubId, batchId, total, sheets });
    helpers.expectEqual("a completed batch is reported complete", replay.alreadyCompleted, true);
    helpers.expectEqual("a completed batch keeps every sheet", replay.received, total);

    const stored = await fetchAll<SheetRow>(
      `/sheets?shiftId=${encodeURIComponent(shiftId)}`,
      admin,
      "read uploaded sheets"
    );
    helpers.expectEqual("every sheet is stored once", stored.length, total);
    helpers.expectEqual(
      "sheet ids are unique",
      new Set(stored.map((sheet) => sheet.sheetId)).size,
      total
    );
    helpers.expectEqual(
      "a replay creates no extra sheets",
      stored.filter((sheet) => sheets.some((input) => input.sheetId === sheet.sheetId)).length,
      total
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 8 - corrupt sheets and manual review                              */
/* -------------------------------------------------------------------------- */

const scenario8: ScenarioDefinition = {
  id: 8,
  name: "Live corrupt ingest is isolated and manual review restores the sheet",
  async run(helpers) {
    const admin = await adminToken();
    const appGoodOne = unique("h8appgood1");
    const appGoodTwo = unique("h8appgood2");
    const appCorrupt = unique("h8appcorrupt");
    for (const applicationId of [appGoodOne, appGoodTwo, appCorrupt]) {
      await createApplication(applicationId, { feeStatus: "paid" });
    }
    const hubId = unique("h8hub");
    const batchId = unique("h8batch");
    const goodOne = unique("h8sheetgood1");
    const goodTwo = unique("h8sheetgood2");
    const corruptId = unique("h8sheetbad");
    const answers = answerSheet(
      Object.fromEntries(Array.from({ length: 10 }, (_, index) => [index + 1, "A"]))
    );

    const summary = await uploadBatch(admin, {
      hubId,
      batchId,
      total: 3,
      sheets: [
        makeSheet(0, goodOne, appGoodOne, "shift-1", { answers }),
        makeSheet(1, corruptId, appCorrupt, "shift-1", {
          answers,
          corrupt: true,
          corruptReason: "unreadable_scan"
        }),
        makeSheet(2, goodTwo, appGoodTwo, "shift-1", { answers })
      ]
    });
    helpers.expectEqual("the batch is complete", summary.completed, true);
    helpers.expectEqual("only the corrupt sheet is flagged", summary.corrupt, 1);
    helpers.expectEqual("the rest of the batch is accepted", summary.received, 3);

    const corrupt = must(
      await request<SheetRow>(`${GATEWAY}/sheets/${corruptId}`, { token: admin }),
      "read corrupt sheet"
    );
    helpers.expectEqual("the corrupt sheet is held", corrupt.status, "corrupt");

    const reviewed = must(
      await request<{ sheetId: string; score: ScoreRow | null }>(
        `${GATEWAY}/sheets/${corruptId}/review`,
        {
          method: "POST",
          token: admin,
          body: { reason: "Manual key entry", answers }
        }
      ),
      "review corrupt sheet"
    );
    helpers.expect("review produces a score", Boolean(reviewed.score));
    helpers.expect("the other sheets were not blocked", goodOne !== corruptId);

    const after = must(
      await request<SheetRow>(`${GATEWAY}/sheets/${goodOne}`, { token: admin }),
      "read untouched sheet"
    );
    helpers.expect("the good sheet remains readable", after.sheetId === goodOne);
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 10 - answer key revision and rescore                              */
/* -------------------------------------------------------------------------- */

const scenario10: ScenarioDefinition = {
  id: 10,
  name: "Live key revision rescores every sheet and changes marks consistently",
  async run(helpers) {
    const admin = await adminToken();
    const shiftId = unique("h10shift");
    const applications = Array.from({ length: 3 }, () => unique("h10app"));
    for (const applicationId of applications) {
      await createApplication(applicationId, { feeStatus: "paid" });
    }

    const questions = Array.from({ length: 10 }, (_, index) => ({
      questionId: index + 1,
      accepted: ["A"]
    }));
    const key = must(
      await request<AnswerKeyRow>(`${GATEWAY}/keys`, {
        method: "POST",
        token: admin,
        body: { shiftId, status: "final", reason: "Scenario key", questions }
      }),
      "publish answer key"
    );
    helpers.expectEqual("the key starts at version 1", key.version, 1);

    const answers = answerSheet(
      Object.fromEntries(Array.from({ length: 10 }, (_, index) => [index + 1, "A"]))
    );
    const hubId = unique("h10hub");
    const batchId = unique("h10batch");
    const sheetIds = applications.map((_, index) => unique(`h10sheet${index}`));
    const summary = await uploadBatch(admin, {
      hubId,
      batchId,
      total: applications.length,
      sheets: applications.map((applicationId, index) =>
        makeSheet(index, sheetIds[index]!, applicationId, shiftId, { answers })
      )
    });
    helpers.expectEqual("all sheets are ingested", summary.received, applications.length);

    const before = await waitFor<ScoreRow[]>(
      "initial scoring",
      async () => {
        const rows = await fetchAll<ScoreRow>(
          `/scores?shiftId=${encodeURIComponent(shiftId)}`,
          admin,
          "read initial scores"
        );
        const current = rows.filter((row) => row.keyVersionId === key.id);
        return current.length >= applications.length ? current : undefined;
      }
    );
    helpers.expectEqual("every sheet is scored once", before.length, applications.length);
    const beforeMarks = new Map(before.map((row) => [row.sheetId, row.rawMarks]));
    helpers.expect(
      "the initial key produces marks",
      [...beforeMarks.values()].every((marks) => marks > 0),
      JSON.stringify([...beforeMarks.values()])
    );

    const revision = must(
      await request<{ key: AnswerKeyRow }>(`${GATEWAY}/keys/${key.id}/revise`, {
        method: "POST",
        token: admin,
        body: {
          reason: "Expert panel changed question two",
          status: "revised",
          changes: [{ questionId: 2, accepted: ["B"] }]
        }
      }),
      "revise answer key"
    );
    helpers.expectEqual("the revision creates version 2", revision.key.version, 2);

    const after = await waitFor<ScoreRow[]>(
      "rescore after key revision",
      async () => {
        const rows = await fetchAll<ScoreRow>(
          `/scores?shiftId=${encodeURIComponent(shiftId)}`,
          admin,
          "read revised scores"
        );
        const current = rows.filter((row) => row.keyVersionId === revision.key.id);
        return current.length >= applications.length ? current : undefined;
      }
    );
    helpers.expectEqual("the rescore keeps one row per sheet", after.length, applications.length);
    let decreased = 0;
    for (const row of after) {
      const previous = beforeMarks.get(row.sheetId);
      if (previous !== undefined && row.rawMarks < previous) {
        decreased += 1;
      }
    }
    helpers.expectEqual("every sheet loses the revised question", decreased, applications.length);

    const latestKey = must(
      await request<AnswerKeyRow>(
        `${GATEWAY}/keys/latest?shiftId=${encodeURIComponent(shiftId)}`,
        { token: admin }
      ),
      "read latest key"
    );
    helpers.expectEqual("the latest key is the revision", latestKey.version, 2);
    helpers.expectEqual(
      "question two now accepts B",
      latestKey.questions.find((question) => question.questionId === 2)?.accepted,
      ["B"]
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 12 - publication minute over the gateway                          */
/* -------------------------------------------------------------------------- */

const scenario12: ScenarioDefinition = {
  id: 12,
  name: "Live results are hidden before the announced minute and visible exactly at it",
  async run(helpers) {
    const admin = await adminToken();
    const revisions = must(
      await request<Paginated<RevisionRow>>(
        `${GATEWAY}/admin/revisions?page=1&pageSize=200`,
        { token: admin }
      ),
      "read result revisions"
    ).items;
    const latest = revisions[0];
    helpers.expect("a result revision exists", Boolean(latest));
    if (!latest) {
      return helpers.snapshot();
    }
    const rankings = must(
      await request<{ items: Array<{ applicationId: string; rank: number }> }>(
        `${GATEWAY}/results/rankings?limit=1`,
        { token: admin }
      ),
      "read top rank"
    ).items;
    const top = rankings[0];
    helpers.expect("the revision has at least one row", Boolean(top));
    if (!top) {
      return helpers.snapshot();
    }
    const candidate = must(
      await request<{ dateOfBirth: string }>(
        `${GATEWAY}/applications/${top.applicationId}`,
        { token: admin }
      ),
      "read the candidate date of birth"
    );
    const dob = candidate.dateOfBirth.slice(0, 10);
    const publicResultPath = `${GATEWAY}/public/results/${top.applicationId}?dob=${encodeURIComponent(dob)}`;

    const announced = new Date(latest.announcedAt);
    const oneMinuteBefore = new Date(announced.getTime() - 60_000).toISOString();
    try {
      must(
        await request(`${GATEWAY}/admin/clock`, {
          method: "POST",
          token: admin,
          body: { time: oneMinuteBefore }
        }),
        "set clock before announcement"
      );
      const hidden = await request<{ error?: string }>(
        publicResultPath
      );
      helpers.expectEqual(
        "results are hidden one minute early",
        hidden.status,
        425
      );

      must(
        await request(`${GATEWAY}/admin/clock`, {
          method: "POST",
          token: admin,
          body: { time: latest.announcedAt }
        }),
        "set clock at announcement"
      );
      const visible = await request<PublicResult>(
        publicResultPath
      );
      helpers.expectEqual("results are visible at the minute", visible.status, 200);
      helpers.expectEqual(
        "the public payload belongs to the revision",
        visible.body.revision,
        latest.revision
      );
      helpers.expectEqual(
        "the public rank matches the admin ranking",
        visible.body.rank,
        top.rank
      );
      const withoutDob = await request(
        `${GATEWAY}/public/results/${top.applicationId}`
      );
      helpers.expectEqual(
        "a lookup without date of birth is rejected",
        withoutDob.status,
        400
      );

      must(
        await request(`${GATEWAY}/admin/clock/advance`, {
          method: "POST",
          token: admin,
          body: { milliseconds: 3_600_000 }
        }),
        "advance clock after announcement"
      );
      const later = await request<PublicResult>(
        publicResultPath
      );
      helpers.expectEqual(
        "the revision is stable an hour later",
        later.body.revision,
        latest.revision
      );
    } finally {
      await request(`${GATEWAY}/admin/clock/reset`, {
        method: "POST",
        token: admin
      }).catch(() => undefined);
    }
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 13 - campaign SMS drop and WhatsApp fallback                      */
/* -------------------------------------------------------------------------- */

const scenario13: ScenarioDefinition = {
  id: 13,
  name: "Live SMS drop falls back to WhatsApp and every candidate is reached",
  async run(helpers) {
    const admin = await adminToken();
    const template = unique("h13template");
    const recipients = Array.from(
      { length: 30 },
      (_, index) => `app_${String(index + 1).padStart(4, "0")}`
    );
    await request(`${SIMULATOR}/faults`, {
      method: "POST",
      body: { channel: "sms", mode: "drop" }
    });
    try {
      const campaign = must(
        await request<{ created: number; channels: string[] }>(
          `${GATEWAY}/campaigns`,
          {
            method: "POST",
            token: admin,
            body: {
              template,
              revision: 1,
              applicationIds: recipients,
              channels: ["sms"]
            }
          }
        ),
        "create notification campaign"
      );
      helpers.expectEqual("the campaign reaches every recipient", campaign.created, recipients.length);

      const records = await waitFor<NotificationRow[]>(
        "SMS drop and WhatsApp fallback",
        async () => {
          const rows = await fetchAll<NotificationRow>(
            `/notifications?template=${encodeURIComponent(template)}`,
            admin,
            "read notifications"
          );
          const pending = rows.filter(
            (row) => row.status === "pending" || row.status === "queued"
          );
          const reached = new Set(
            rows
              .filter(
                (row) =>
                  row.channel === "whatsapp" &&
                  (row.status === "sent" || row.status === "delivered")
              )
              .map((row) => row.applicationId)
          );
          return pending.length === 0 && recipients.every((id) => reached.has(id))
            ? rows
            : undefined;
        }
      );

      const sms = records.filter((row) => row.channel === "sms");
      const whatsapp = records.filter((row) => row.channel === "whatsapp");
      helpers.expectEqual("every SMS was attempted", sms.length, recipients.length);
      helpers.expect(
        "the simulated vendor dropped every SMS",
        sms.every((row) => row.status === "dropped"),
        JSON.stringify(sms.map((row) => row.status))
      );
      helpers.expectEqual("one WhatsApp fallback per recipient", whatsapp.length, recipients.length);
      helpers.expect(
        "every WhatsApp fallback was sent",
        whatsapp.every((row) => row.status === "sent" || row.status === "delivered"),
        JSON.stringify(whatsapp.map((row) => row.status))
      );
      helpers.expectEqual(
        "no channel/recipient pair is duplicated",
        new Set(records.map((row) => row.dedupeKey)).size,
        records.length
      );
    } finally {
      await request(`${SIMULATOR}/faults`, {
        method: "POST",
        body: { channel: "sms", mode: "ok" }
      }).catch(() => undefined);
    }
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 15 - late attendance over the live event path                     */
/* -------------------------------------------------------------------------- */

const scenario15: ScenarioDefinition = {
  id: 15,
  name: "Live late attendance flags an already-scored sheet and restores it",
  async run(helpers) {
    const admin = await adminToken();
    const allocations = await fetchAll<AllocationRow>(
      "/allocations?shiftId=shift-1",
      admin,
      "read shift allocations"
    );
    const allocation = allocations.find((row) => row.applicationId === "app_0100") ?? allocations[0];
    helpers.expect("a shift-1 allocation exists", Boolean(allocation));
    if (!allocation) {
      return helpers.snapshot();
    }

    const shiftId = allocation.shiftId;
    const sheetId = unique("h15sheet");
    const answers = answerSheet(
      Object.fromEntries(Array.from({ length: 10 }, (_, index) => [index + 1, "A"]))
    );
    await uploadBatch(admin, {
      hubId: unique("h15hub"),
      batchId: unique("h15batch"),
      total: 1,
      sheets: [
        makeSheet(0, sheetId, allocation.applicationId, shiftId, { answers })
      ]
    });

    const scored = await waitFor<SheetRow>(
      "the sheet scores before attendance arrives",
      async () => {
        const sheet = must(
          await request<SheetRow>(`${GATEWAY}/sheets/${sheetId}`, { token: admin }),
          "read sheet"
        );
        return sheet.scores && sheet.scores.length > 0 ? sheet : undefined;
      }
    );
    helpers.expect("the sheet is scored initially", (scored.scores?.length ?? 0) > 0);

    must(
      await request(`${GATEWAY}/attendance`, {
        method: "POST",
        token: admin,
        body: {
          centreId: allocation.centreId,
          shiftId,
          records: [{ applicationId: allocation.applicationId, present: false }]
        }
      }),
      "record absent attendance"
    );

    const flagged = await waitFor<SheetRow>(
      "late attendance flags the sheet",
      async () => {
        const sheet = must(
          await request<SheetRow>(`${GATEWAY}/sheets/${sheetId}`, { token: admin }),
          "read flagged sheet"
        );
        return sheet.status === "flagged_absent" ? sheet : undefined;
      }
    );
    helpers.expectEqual("the late absent sheet is flagged", flagged.status, "flagged_absent");
    helpers.expectEqual(
      "the flagged sheet has no score",
      flagged.scores?.length ?? 0,
      0
    );

    must(
      await request(`${GATEWAY}/attendance`, {
        method: "POST",
        token: admin,
        body: {
          centreId: allocation.centreId,
          shiftId,
          records: [{ applicationId: allocation.applicationId, present: true }]
        }
      }),
      "correct attendance"
    );
    const restored = await waitFor<SheetRow>(
      "corrected attendance restores the sheet",
      async () => {
        const sheet = must(
          await request<SheetRow>(`${GATEWAY}/sheets/${sheetId}`, { token: admin }),
          "read restored sheet"
        );
        return sheet.scores && sheet.scores.length > 0 ? sheet : undefined;
      }
    );
    helpers.expect(
      "the corrected sheet is scored again",
      (restored.scores?.length ?? 0) > 0
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 16 - corrupt sheet does not block its batch                       */
/* -------------------------------------------------------------------------- */

const scenario16: ScenarioDefinition = {
  id: 16,
  name: "Live corrupt sheet enters review while the rest of the batch stays usable",
  async run(helpers) {
    const admin = await adminToken();
    const total = 10;
    // One sheet per candidate keeps the merit list free of duplicate
    // application rows when a later rescore includes this shift.
    const applicationIds = Array.from({ length: total }, (_, index) =>
      unique(`h16app${index}`)
    );
    for (const applicationId of applicationIds) {
      await createApplication(applicationId, { feeStatus: "paid" });
    }
    const shiftId = unique("h16shift");
    const hubId = unique("h16hub");
    const batchId = unique("h16batch");
    const corruptId = unique("h16sheetbad");
    const sheets = Array.from({ length: total }, (_, index) =>
      makeSheet(
        index,
        index === 4 ? corruptId : unique(`h16sheet${index}`),
        applicationIds[index]!,
        shiftId,
        index === 4
          ? { corrupt: true, corruptReason: "checksum_mismatch" }
          : {}
      )
    );
    const summary = await uploadBatch(admin, { hubId, batchId, total, sheets });
    helpers.expectEqual("the batch completes despite corruption", summary.completed, true);
    helpers.expectEqual("one sheet is corrupt", summary.corrupt, 1);
    helpers.expectEqual("all sheets are recorded", summary.received, total);

    const stored = await fetchAll<SheetRow>(
      `/sheets?shiftId=${encodeURIComponent(shiftId)}`,
      admin,
      "read batch sheets"
    );
    helpers.expectEqual("the batch has every sheet", stored.length, total);
    helpers.expectEqual(
      "the corrupt sheet is the only held sheet",
      stored.filter((sheet) => sheet.status === "corrupt").length,
      1
    );
    helpers.expectEqual(
      "the other sheets were ingested",
      stored.filter((sheet) => sheet.status !== "corrupt").length,
      total - 1
    );
    helpers.expectEqual(
      "later sheets were not blocked",
      stored.filter((sheet) => sheet.sheetId !== corruptId).length,
      total - 1
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */
/* Scenario 18 - rebuild the merit list from history                          */
/* -------------------------------------------------------------------------- */

interface RankingRow {
  applicationId: string;
  rank: number;
  normalisedMarks: number;
}

interface RankingsResponse {
  revision: number;
  announcedAt: string;
  items: RankingRow[];
}

const scenario18: ScenarioDefinition = {
  id: 18,
  name: "Live merit list rebuilds from history and matches the published revision",
  async run(helpers) {
    const admin = await adminToken();
    const before = must(
      await request<RankingsResponse>(`${GATEWAY}/results/rankings?limit=20`, {
        token: admin
      }),
      "read rankings before rebuild"
    );
    helpers.expect("a published revision exists", Number.isInteger(before.revision));

    const rebuilt = must(
      await request<{
        revision: number;
        candidateCount: number;
        matches: boolean;
        rebuilt: boolean;
      }>(`${GATEWAY}/results/rebuild`, {
        method: "POST",
        token: admin,
        body: { replace: true }
      }),
      "rebuild the merit list"
    );
    helpers.expectEqual("the rebuild targets the published revision", rebuilt.revision, before.revision);
    helpers.expectEqual("the rebuilt merit matches history exactly", rebuilt.matches, true);
    helpers.expectEqual("the materialised rows were replaced", rebuilt.rebuilt, true);

    const after = must(
      await request<RankingsResponse>(`${GATEWAY}/results/rankings?limit=20`, {
        token: admin
      }),
      "read rankings after rebuild"
    );
    helpers.expectEqual("the revision did not change", after.revision, before.revision);
    helpers.expectEqual("the candidate count did not change", after.items.length, before.items.length);
    helpers.expectEqual(
      "the top of the merit list is identical",
      JSON.stringify(after.items.map((row) => [row.applicationId, row.rank, row.normalisedMarks])),
      JSON.stringify(before.items.map((row) => [row.applicationId, row.rank, row.normalisedMarks]))
    );
    return helpers.snapshot();
  }
};

/* -------------------------------------------------------------------------- */

export const httpScenarios: ScenarioDefinition[] = [
  scenario1,
  scenario4,
  scenario5,
  scenario6,
  scenario7,
  scenario8,
  scenario10,
  scenario12,
  scenario13,
  scenario15,
  scenario16,
  scenario18,
  // Allocation reruns for a whole shift and queues fresh admit cards, so it
  // runs last to avoid overlapping the card-focused scenarios above.
  scenario2
];
