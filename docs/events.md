# Event and Queue Catalogue

This document is the operational contract for asynchronous work in ParikshaHub.
It lists the event envelope, every event type, every queue, the retry and
dead-letter rules, and how a department verifies a signed selection payload.

The implementation lives in:

- `packages/shared/src/index.ts` - event names, payload types, queue names and the
  shared retry policy.
- `packages/bus/src/rabbit.ts` - RabbitMQ topology, publisher confirms, retry
  queues and dead-letter routing.
- `packages/platform/src/outbox.ts` - transactional outbox writer and dispatcher.
- `packages/bus/src/index.ts` - `withInbox` consumer deduplication.
- `services/worker/src/index.ts` - the six queue consumers plus the department
  and candidate notification sweepers.

## 1. Envelope

Every event uses the same envelope. Consumers must ignore unknown fields and
tolerate a newer `version` through an upcaster where one exists.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | yes | Globally unique event identifier. Also the RabbitMQ `messageId`. |
| `type` | string | yes | Dotted event name, for example `application.fee.confirmed`. |
| `version` | integer | yes | Schema version of the event type. Starts at 1. |
| `occurredAt` | string | yes | ISO 8601 timestamp from the shared platform clock. |
| `producer` | string | yes | Service that produced the event, for example `applications`. |
| `correlationId` | string | yes | Shared identifier for one business transaction. Forwarded across HTTP, jobs and events. |
| `causationId` | string | no | Identifier of the event that directly caused this one. |
| `payload` | object | yes | Event-specific body, listed per type below. |

RabbitMQ properties on publish:

| Property | Value |
| --- | --- |
| Exchange | `pariksha.events`, type `topic`, durable |
| Routing key | the event `type` |
| Delivery mode | persistent |
| `messageId` | event `id` |
| `correlationId` | event `correlationId` |
| Header `x-event-version` | event `version` |
| Header `x-producer` | event `producer` |

## 2. Naming, versioning and upcasting

- Event names use `<domain>.<entity>.<verb>`, for example `admitcard.reissued`.
- Queue names use a fixed `pariksha.<kind>.jobs` form for work and
  `pariksha.<kind>.dlq` for dead letters.
- Subscription queues use `pariksha.events.<consumer>.<event-type>`.
- Versions only increase. Breaking payload changes require a new version and an
  upcaster in `packages/domain/src/events.ts`.
- Two upcasters exist today:
  - `application.submitted` v1 -> v2 adds `accessibility: "none"`.
  - `result.published` v1 -> v2 adds `reason: "initial publication"`.
- `dispatchTolerantly` drops an event with no registered upcaster instead of
  crashing the consumer, and records the decision.

## 3. Event catalogue

Producers write events through the transactional outbox. The dispatcher publishes
them after the database transaction commits.

| Event | Version | Producer | Consumers | Payload |
| --- | --- | --- | --- | --- |
| `application.submitted` | 2 | applications | none yet | `applicationId`, `applicantId`, `submittedAt`, `districtPreferences`, `accessibility` |
| `application.fee.confirmed` | 1 | applications | none yet | `applicationId`, `gatewayPaymentId`, `amountPaise`, `confirmedAt` |
| `application.fee.waived` | 1 | applications | none yet | `applicationId`, `reason` |
| `application.photo.updated` | 1 | applications | exam | `applicationId`, `photoVersion` |
| `objection.filed` | 1 | applications | none yet | `objectionId`, `applicationId`, `questionId`, `shiftId`, `paymentId`, `amountPaise` |
| `objection.resolved` | 1 | applications, scoring | none yet | `objectionId`, `applicationId`, `upheld`, `refundId`, `resolvedAt` |
| `allocation.requested` | 1 | exam | worker job `pariksha.allocation.jobs` is the actual trigger; the event records intent | `runId`, `shiftId`, `reason`, `centreId` |
| `allocation.completed` | 1 | worker / exam | exam | `runId`, `shiftId`, `assigned`, `unallocated`, `completedAt` |
| `centre.cancelled` | 1 | exam | worker path triggers reallocation | `centreId`, `districtId`, `cancelledAt` |
| `admitcard.batch.requested` | 1 | exam | worker job `pariksha.admitcard.jobs` | `batchId`, `shiftId`, `priority`, `applicationIds` |
| `admitcard.generated` | 1 | exam / worker | none yet | `admitCardId`, `applicationId`, `version`, `objectKey`, `qrToken`, `generatedAt` |
| `admitcard.reissued` | 1 | exam / worker | none yet | `admitCardId`, `applicationId`, `version`, `reason` |
| `admitcard.invalidated` | 1 | exam / worker | none yet | `admitCardId`, `applicationId`, `replacedBy`, `reason` |
| `sheet.uploaded` | 1 | scoring | none yet | `sheetId`, `hubId`, `batchId`, `applicationId`, `shiftId`, `imageKey`, `checksum` |
| `sheet.corrupt` | 1 | scoring | none yet | `sheetId`, `hubId`, `imageKey`, `reason` |
| `sheet.review.required` | 1 | scoring | none yet | `sheetId`, `reason`, `priority` |
| `sheet.scored` | 1 | scoring | none yet | `sheetId`, `applicationId`, `shiftId`, `keyVersionId`, `rawMarks`, `scoredAt` |
| `key.published` | 1 | scoring | none yet | `keyVersionId`, `shiftId`, `version`, `publishedAt` |
| `key.revised` | 1 | scoring | none yet | `keyVersionId`, `shiftId`, `version`, `previousKeyVersionId`, `changedQuestions`, `droppedQuestions`, `reason`, `publishedAt` |
| `rescore.requested` | 1 | scoring | worker job `pariksha.scoring.jobs` | `keyVersionId`, `shiftId`, `reason`, `requestedAt` |
| `attendance.recorded` | 1 | exam | scoring | `centreId`, `shiftId`, `applicationId`, `present`, `receivedAt` |
| `result.published` | 2 | scoring | notifications | `revision`, `publishedAt`, `announcedAt`, `candidateCount`, `reason` |
| `result.revised` | 1 | scoring | notifications | `revision`, `previousRevision`, `publishedAt`, `reason`, `changedCandidates`, `affectedDepartmentIds` |
| `notification.requested` | 1 | notifications | notifications (queues one delivery) | `notificationId`, `applicationId`, `channel`, `template`, `revision` |
| `notification.sent` | 1 | notifications | none yet | `notificationId`, `applicationId`, `channel`, `template`, `vendorMessageId`, `sentAt` |
| `notification.delivered` | 1 | notifications | none yet | `notificationId`, `applicationId`, `channel`, `template`, `vendorMessageId`, `deliveredAt` |
| `notification.failed` | 1 | notifications | none yet | `notificationId`, `applicationId`, `channel`, `reason`, `attempt`, optional `vendorMessageId`, `template` |
| `department.notification.requested` | 1 | notifications | worker job `pariksha.department.jobs` | `notificationId`, `departmentId`, `postId`, `revision`, `selectionHash` |
| `department.notification.delivered` | 1 | notifications | none yet | `notificationId`, `departmentId`, `deliveredAt`, `attempt` |
| `merit.rebuild.requested` | 1 | scoring | notifications | `revision`, `reason` |

The "Consumers" column lists live subscriptions. An event with `none yet` is
still written to the outbox and published so a new consumer can be added without
changing the producer; the admin event view and the audit trail read it.

## 4. Subscription topology

A subscription declares its own durable queue and binds it to the topic
exchange. Two consumers of the same event therefore do not compete for messages.

| Consumer name | Event | Handler effect |
| --- | --- | --- |
| `exam.photo-updated` | `application.photo.updated` | Queues one admit-card regeneration at photo priority (100). |
| `exam.allocation-completed` | `allocation.completed` | Creates the bulk admit-card batch for the shift at bulk priority (10). |
| `scoring.attendance-recorded` | `attendance.recorded` | Flags an absent candidate's sheets, deletes their scores and restores them if attendance is later corrected. |
| `notifications.result-published` | `result.published` | Creates the candidate SMS campaign and the signed department campaign for the revision. |
| `notifications.result-revised` | `result.revised` | Creates the correction campaign and re-sends affected department selections. |
| `notifications.requested` | `notification.requested` | Materialises one notification row and queues delivery. |
| `notifications.merit-rebuild` | `merit.rebuild.requested` | Re-creates department notifications for a revision. |

## 5. Work queues

Work queues are durable, declare `maxPriority: 10`, and carry a JSON
`JobMessage` (not an event envelope).

| Queue | Consumer kind | Prefetch | Max attempts | Retry base | Used for |
| --- | --- | --- | --- | --- | --- |
| `pariksha.admitcard.jobs` | `admitcard` | 8 | 8 | 1 s | Generate or regenerate one admit card; versioned. |
| `pariksha.allocation.jobs` | `allocation` | 1 | 5 | 2 s | Run the deterministic allocator for a shift or a cancelled centre. |
| `pariksha.scan.jobs` | `scan` | 4 | 6 | 2 s | Forward a received scan batch to the scoring service. |
| `pariksha.scoring.jobs` | `scoring` | 8 | 8 | 1 s | Score one sheet, or rescore a shift against a revised key. |
| `pariksha.notification.jobs` | `notification` | 16 | 8 | 1 s | Deliver one candidate notification with channel fallback. |
| `pariksha.department.jobs` | `department` | 4 | 8 | 5 s | Deliver one signed department selection. |

Priority values in use:

| Priority | Meaning |
| --- | --- |
| 10 | Bulk admit-card generation or routine batch work. |
| 100 | Photo-update regeneration. |
| 200 | Reissue, centre cancellation or another urgent correction. |
| 5 | Default notification work. |
| 6 | Department sweep retry. |

RabbitMQ priority is per delivery; a consumer with `prefetch` 8 may still have
lower-priority messages in flight. Priority changes the order of pending work, not
the guarantee that an urgent job is alone on the worker.

## 6. Retry, dead-letter and long retry

### RabbitMQ short retry

For a work queue or subscription with `maxAttempts = N`, the consumer declares
retry queues `retry.2` through `retry.N`. A failed delivery is republished to the
next retry queue with an incremented `x-attempt` header; that queue has an
`x-message-ttl` and dead-letters back to the original queue when the TTL expires.

The delay for attempt `a` (2 <= a <= N) is:

```text
delay = min(5 minutes, retryBaseMs * 2^(a - 2))
```

The attempt limit is enforced with `x-attempt`. When `attempt >= maxAttempts`, the
message is published to `<queue>.dlq` with `x-attempt`, `x-error` (truncated to
500 characters) and `x-failed-at`, then acknowledged. A DLQ message is not lost;
it waits for an operator or a replay tool.

The Rabbit adapter retry TTL is deterministic. `retryDelayMs` in
`packages/shared` defines a jittered policy for consumers that need one; the
current Rabbit topology does not apply jitter.

### Department long retry

An endpoint can be down for a day, which is far longer than the eight short
attempts. Department deliveries therefore have a second, PostgreSQL-backed
mechanism:

1. The notification row stores `status`, `attempts`, `lastError`, `signature`,
   `payload` and `nextAttemptAt`.
2. On failure, `deliverDepartmentNotification` increments `attempts`, computes
   `backoffMinutes = min(1440, 2^attempts)` and stores
   `nextAttemptAt = now + backoffMinutes`.
3. After 20 attempts the row becomes `failed`; before that it stays `pending`.
4. Every worker with the `department` kind runs a sweeper every 5 seconds. It
   selects due `pending` rows, leases each row by moving `nextAttemptAt` forward
   15 seconds with a conditional `updateMany`, and enqueues a normal department
   job. If two replicas sweep at once, only one lease succeeds.
5. A crash after the lease but before enqueue delays the notification by one
   sweep interval; it does not lose it.

This is intentionally at-least-once. Delivery is idempotent by notification id:
the row becomes `delivered` with an attempt count, and a later replay returns
`skipped`.

### Candidate notification recovery and receipts

Candidate notifications deduplicate on `(applicationId, channel, template, revision)`:

1. When SMS is dropped or fails, delivery creates one WhatsApp fallback row with its own dedupe key. If WhatsApp exhausts 6 attempts, it falls back to SMS.
2. Vendors that confirm asynchronously call `POST /internal/receipts` with `vendorMessageId`. Matched receipts transition the row to `delivered` (`notification.delivered`) or `failed` (`notification.failed`, creating an SMS fallback for non-SMS channels). Unmatched receipts return `202` so the vendor simulator retries once the send transaction commits.
3. Every worker with the `notification` kind runs `sweepPendingNotifications` every 5 seconds. It selects `pending` rows with `nextAttemptAt <= now`, leases each with a 15-second forward shift, and re-enqueues them so un-published or retry-exhausted rows recover automatically.

### Outbox dispatch

- A state change and its event are written in one transaction.
- Seven processes run a dispatcher. Rows are claimed with
  `FOR UPDATE SKIP LOCKED` and a 60-second lease.
- Eligibility is evaluated against the shared simulated clock (`nextAttemptAt`),
  not wall time.
- Publishing uses a confirm channel; a failed publish returns the row to
  `pending` with exponential backoff.
- The admin view is `GET /admin/outbox`; recent events are
  `GET /admin/events`.

### Inbox deduplication

`withInbox` inserts `(consumer, eventId)` into `inbox_events` in the same
transaction as the handler's writes where possible. A duplicate insert either
skips the handler or is treated as a successful retry. Consumers must still be
idempotent on their own keys; the inbox is a guard, not a substitute for domain
idempotency.

## 7. Department signature verification

Department payloads are signed with HMAC-SHA256 over the exact JSON string that
is sent, using the department's `signingSecret`.

Request headers:

| Header | Value |
| --- | --- |
| `content-type` | `application/json` |
| `x-pariksha-signature` | lowercase hex HMAC-SHA256 of the raw request body |
| `x-pariksha-revision` | result revision number |

Payload shape:

```json
{
  "departmentId": "dept_revenue",
  "postId": "post_revenue_1",
  "revision": 1,
  "reason": "initial publication",
  "candidateIds": ["app_0001", "app_0002"],
  "selectionHash": "9f2c..."
}
```

`selectionHash` is the first 16 hex characters of the HMAC of the
comma-joined candidate ids. It lets the receiver check the selected set without
recomputing the whole payload.

The receiver must:

1. Read the raw body bytes before parsing JSON.
2. Compute `HMAC-SHA256(secret, rawBody)` and compare it with
   `x-pariksha-signature` using a timing-safe comparison.
3. Reject with `400 invalid_signature` when the comparison fails.
4. Return `2xx` only after the payload is accepted. A non-2xx or timeout keeps
   the notification pending for the sweeper.

Verify a captured request manually:

```bash
printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$DEPARTMENT_SECRET" -hex
```

The printed digest must equal the `x-pariksha-signature` header. The simulator
implements the same check in `services/simulators/src/index.ts`.

## 8. Failure behaviour by queue

| Failure | Behaviour |
| --- | --- |
| Worker killed with jobs in flight | Unacknowledged deliveries return to the queue; another replica or the restarted worker consumes them. |
| RabbitMQ unavailable | Services fail readiness and keep retrying the connection; outbox rows remain `pending`. |
| PostgreSQL unavailable | Services fail readiness; consumers retry. No event is published without a committed row. |
| Scoring service down | Scan jobs retry with backoff and eventually dead-letter; the original batch remains in object storage and can be replayed. |
| Admit-card object storage down | Card generation retries; an existing card stays current until a newer version is committed. |
| Department endpoint down | Short retries, then the PostgreSQL sweeper with exponential backoff for up to 20 attempts. |
| Poison message | After the attempt limit it lands in the queue's DLQ with the error headers. |
| Duplicate delivery | Inbox guard plus unique ids (payment id, objection id, notification id, card version) make the handler a no-op. |
