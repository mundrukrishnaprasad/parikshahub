/**
 * Result notifications.
 *
 * Two channels are modelled: SMS (cheap, 100 messages/second, silently drops
 * about 2%) and WhatsApp (more expensive, more reliable, late delivery
 * receipts). A candidate must be reached at least once, and must never receive
 * the same template twice on the same channel.
 *
 * The 100/second SMS limit and the "9 lakh within 30 minutes" requirement
 * conflict. The platform therefore runs SMS and WhatsApp in parallel and uses
 * WhatsApp as the fallback for anyone SMS did not reach. The conflict and the
 * cost trade-off are recorded in docs/solution.md.
 */

export type Channel = "sms" | "whatsapp" | "email";
export type NotificationStatus = "pending" | "sent" | "delivered" | "dropped" | "failed";

export interface NotificationRecord {
  id: string;
  applicationId: string;
  channel: Channel;
  template: string;
  revision: number;
  dedupeKey: string;
  status: NotificationStatus;
  attempts: number;
  vendorMessageId?: string;
  sentAt?: string;
  deliveredAt?: string;
  failureReason?: string;
}

export interface NotificationState {
  records: NotificationRecord[];
}

export interface VendorMessage {
  messageId: string;
  dropped: boolean;
  costPaise: number;
}

export interface Vendor {
  send(input: {
    applicationId: string;
    channel: Channel;
    template: string;
    revision: number;
    dedupeKey: string;
  }): VendorMessage;
  receipt(messageId: string, deliveredAt: string): void;
}

export interface NotificationPolicy {
  /** Maximum messages per second for this channel. */
  maxPerSecond: number;
  /** Probability in [0,1] that the vendor silently drops a message. */
  dropRate: number;
  costPaise: number;
}

export const SMS_POLICY: NotificationPolicy = {
  maxPerSecond: 100,
  dropRate: 0.02,
  costPaise: 20
};

export const WHATSAPP_POLICY: NotificationPolicy = {
  maxPerSecond: 500,
  dropRate: 0.001,
  costPaise: 80
};

export function dedupeKey(
  applicationId: string,
  channel: Channel,
  template: string,
  revision: number
): string {
  return `${applicationId}:${channel}:${template}:${revision}`;
}

function hashToUnit(value: string): number {
  let hash = 2166136261;
  for (const character of value) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296;
}

/**
 * Deterministic vendor simulation. Given the same seed and the same dedupe
 * key, the same message is dropped every time. This makes scenario 13
 * repeatable from a seed.
 */
export function simulatedVendor(seed: number): Vendor {
  const receipts = new Map<string, string>();
  return {
    send(input) {
      const messageId = `msg_${hashToUnit(`${seed}:${input.dedupeKey}`).toString(16).slice(2, 12)}`;
      const dropped =
        input.channel !== "email" &&
        hashToUnit(`${seed}:${input.dedupeKey}:drop`) <
          (input.channel === "sms" ? SMS_POLICY.dropRate : WHATSAPP_POLICY.dropRate);
      return {
        messageId,
        dropped,
        costPaise:
          input.channel === "sms"
            ? SMS_POLICY.costPaise
            : input.channel === "whatsapp"
              ? WHATSAPP_POLICY.costPaise
              : 0
      };
    },
    receipt(messageId, deliveredAt) {
      receipts.set(messageId, deliveredAt);
    }
  };
}

export function existingNotification(
  state: NotificationState,
  applicationId: string,
  channel: Channel,
  template: string,
  revision: number
): NotificationRecord | undefined {
  const key = dedupeKey(applicationId, channel, template, revision);
  return state.records.find((record) => record.dedupeKey === key);
}

export interface CampaignResult {
  state: NotificationState;
  attempted: number;
  sent: number;
  dropped: number;
  duplicatesSkipped: number;
  costPaise: number;
  durationMs: number;
}

/**
 * Sends one campaign. The caller can run the SMS and WhatsApp campaigns in
 * parallel; `rateLimitMs` models the vendor's throughput and is returned so the
 * caller can decide whether the 30-minute target is reachable.
 */
export function campaignDurationMs(
  recipientCount: number,
  policy: NotificationPolicy
): number {
  return Math.ceil((recipientCount / policy.maxPerSecond) * 1000);
}

export function sendCampaign(
  state: NotificationState,
  recipients: readonly string[],
  channel: Channel,
  template: string,
  revision: number,
  options: {
    vendor: Vendor;
    policy: NotificationPolicy;
    now: string;
    /** Start offset in milliseconds, used when running channels in parallel. */
    startOffsetMs?: number;
  }
): CampaignResult {
  const records = [...state.records];
  const existingKeys = new Set(records.map((record) => record.dedupeKey));
  let sent = 0;
  let dropped = 0;
  let duplicatesSkipped = 0;
  let costPaise = 0;

  for (let index = 0; index < recipients.length; index += 1) {
    const applicationId = recipients[index]!;
    const key = dedupeKey(applicationId, channel, template, revision);
    if (existingKeys.has(key)) {
      duplicatesSkipped += 1;
      continue;
    }
    existingKeys.add(key);
    const message = options.vendor.send({
      applicationId,
      channel,
      template,
      revision,
      dedupeKey: key
    });
    costPaise += message.costPaise;
    const record: NotificationRecord = {
      id: message.messageId,
      applicationId,
      channel,
      template,
      revision,
      dedupeKey: key,
      status: message.dropped ? "dropped" : "sent",
      attempts: 1,
      vendorMessageId: message.messageId,
      sentAt: options.now
    };
    records.push(record);
    if (message.dropped) {
      dropped += 1;
    } else {
      sent += 1;
    }
  }

  return {
    state: { records },
    attempted: recipients.length,
    sent,
    dropped,
    duplicatesSkipped,
    costPaise,
    durationMs: campaignDurationMs(recipients.length, options.policy)
  };
}

export function applyDeliveryReceipt(
  state: NotificationState,
  vendorMessageId: string,
  deliveredAt: string
): NotificationState {
  return {
    records: state.records.map((record) =>
      record.vendorMessageId === vendorMessageId
        ? { ...record, status: "delivered" as const, deliveredAt }
        : record
    )
  };
}

export function reachedCandidates(
  state: NotificationState,
  template: string,
  revision: number
): Set<string> {
  return new Set(
    state.records
      .filter(
        (record) =>
          record.template === template &&
          record.revision === revision &&
          (record.status === "sent" || record.status === "delivered")
      )
      .map((record) => record.applicationId)
  );
}

export function unreachedCandidates(
  state: NotificationState,
  recipients: readonly string[],
  template: string,
  revision: number
): string[] {
  const reached = reachedCandidates(state, template, revision);
  return recipients.filter((applicationId) => !reached.has(applicationId));
}

/**
 * Runs SMS first, then WhatsApp for anyone not reached. Returns the final state
 * and the number of candidates who still need a retry after the vendor's late
 * receipts settle.
 */
export function notifyWithFallback(
  state: NotificationState,
  recipients: readonly string[],
  options: {
    template: string;
    revision: number;
    now: string;
    seed: number;
  }
): {
  state: NotificationState;
  sms: CampaignResult;
  whatsapp: CampaignResult;
  unreached: string[];
  totalCostPaise: number;
  smsDurationMs: number;
  whatsappDurationMs: number;
} {
  const vendor = simulatedVendor(options.seed);
  const sms = sendCampaign(
    state,
    recipients,
    "sms",
    options.template,
    options.revision,
    { vendor, policy: SMS_POLICY, now: options.now }
  );
  const missing = unreachedCandidates(
    sms.state,
    recipients,
    options.template,
    options.revision
  );
  const whatsapp = sendCampaign(
    sms.state,
    missing,
    "whatsapp",
    options.template,
    options.revision,
    { vendor, policy: WHATSAPP_POLICY, now: options.now }
  );
  return {
    state: whatsapp.state,
    sms,
    whatsapp,
    unreached: unreachedCandidates(
      whatsapp.state,
      recipients,
      options.template,
      options.revision
    ),
    totalCostPaise: sms.costPaise + whatsapp.costPaise,
    smsDurationMs: sms.durationMs,
    whatsappDurationMs: whatsapp.durationMs
  };
}

/**
 * Keeps retrying the fallback channel until every recipient is reached. Each
 * round uses a new vendor seed but the same dedupe keys, so a candidate who was
 * already reached is never messaged twice on the same channel.
 */
export function reachEveryone(
  state: NotificationState,
  recipients: readonly string[],
  options: {
    template: string;
    revision: number;
    now: string;
    seed: number;
    maxRounds?: number;
  }
): {
  state: NotificationState;
  rounds: CampaignResult[];
  unreached: string[];
  totalCostPaise: number;
} {
  let working = state;
  const rounds: CampaignResult[] = [];
  let totalCostPaise = 0;
  const maxRounds = options.maxRounds ?? 10;
  let unreached: string[] = [...recipients];

  for (let round = 0; round < maxRounds && unreached.length > 0; round += 1) {
    const vendor = simulatedVendor(options.seed + round);
    const result = sendCampaign(
      working,
      unreached,
      "whatsapp",
      options.template,
      options.revision,
      {
        vendor,
        policy: WHATSAPP_POLICY,
        now: options.now
      }
    );
    working = result.state;
    rounds.push(result);
    totalCostPaise += result.costPaise;
    unreached = unreachedCandidates(
      working,
      recipients,
      options.template,
      options.revision
    );
  }

  return { state: working, rounds, unreached, totalCostPaise };
}

export function verifyNotificationInvariants(state: NotificationState): {
  ok: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const record of state.records) {
    if (seen.has(record.dedupeKey)) {
      violations.push(`duplicate notification ${record.dedupeKey}`);
    }
    seen.add(record.dedupeKey);
  }
  return { ok: violations.length === 0, violations };
}

/* -------------------------------------------------------------------------- */
/* Department notifications                                                   */
/* -------------------------------------------------------------------------- */

import { createHmac, timingSafeEqual } from "node:crypto";

export type DepartmentDeliveryStatus = "pending" | "delivered" | "failed";

export interface DepartmentNotification {
  id: string;
  departmentId: string;
  postId: string;
  revision: number;
  selectionHash: string;
  payload: string;
  signature: string;
  status: DepartmentDeliveryStatus;
  attempts: number;
  nextAttemptAt: string;
  deliveredAt?: string;
  lastError?: string;
}

export interface DepartmentState {
  notifications: DepartmentNotification[];
}

export function emptyDepartmentState(): DepartmentState {
  return { notifications: [] };
}

export function signDepartmentPayload(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function verifyDepartmentSignature(
  secret: string,
  payload: string,
  signature: string
): boolean {
  const expected = Buffer.from(signDepartmentPayload(secret, payload));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function enqueueDepartmentNotifications(
  state: DepartmentState,
  input: {
    secret: string;
    revision: number;
    now: string;
    selections: ReadonlyArray<{
      departmentId: string;
      postId: string;
      candidateIds: string[];
    }>;
  }
): DepartmentState {
  const notifications = [...state.notifications];
  for (const selection of input.selections) {
    const selectionHash = signDepartmentPayload(
      input.secret,
      selection.candidateIds.join(",")
    ).slice(0, 16);
    const payload = JSON.stringify({
      departmentId: selection.departmentId,
      postId: selection.postId,
      revision: input.revision,
      candidateIds: selection.candidateIds,
      selectionHash
    });
    const id = `dept_${selection.departmentId}_${selection.postId}_r${input.revision}`;
    if (notifications.some((notification) => notification.id === id)) {
      continue;
    }
    notifications.push({
      id,
      departmentId: selection.departmentId,
      postId: selection.postId,
      revision: input.revision,
      selectionHash,
      payload,
      signature: signDepartmentPayload(input.secret, payload),
      status: "pending",
      attempts: 0,
      nextAttemptAt: input.now
    });
  }
  return { notifications };
}

export function deliverDepartmentNotifications(
  state: DepartmentState,
  input: {
    now: string;
    /** Departments whose endpoint is currently down. */
    downDepartmentIds: ReadonlySet<string>;
    maxAttempts: number;
  }
): DepartmentState {
  const notifications = state.notifications.map((notification) => {
    if (notification.status === "delivered") {
      return notification;
    }
    if (notification.nextAttemptAt > input.now) {
      return notification;
    }
    if (input.downDepartmentIds.has(notification.departmentId)) {
      const attempts = notification.attempts + 1;
      const backoffMinutes = Math.min(24 * 60, 2 ** attempts);
      return {
        ...notification,
        status: attempts >= input.maxAttempts ? ("failed" as const) : ("pending" as const),
        attempts,
        lastError: "endpoint_down",
        nextAttemptAt: new Date(
          new Date(input.now).getTime() + backoffMinutes * 60_000
        ).toISOString()
      };
    }
    return {
      ...notification,
      status: "delivered" as const,
      attempts: notification.attempts + 1,
      deliveredAt: input.now,
      lastError: undefined
    };
  });
  return { notifications };
}
