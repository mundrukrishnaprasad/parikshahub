# Solution Document

ParikshaHub is an event-driven exam-lifecycle platform built for the Algohire
Technologies Software Engineer (Full Stack) take-home assessment. This document
records the requirements derived from the brief, the conflicts found in it, the
architecture and service boundaries, the decisions behind them, the scenario
results, the known gaps and how AI tools were used.

The repository is deliberately runnable before it is ambitious. A reviewer can
start every service, worker, data store, broker, object store and simulator with
one Docker command, then run the tests, the scenario runner and the load test
inside the same environment.

## 1. Scope and order of work

The brief says the platform will not be finished and asks for a defended order of
work. The order was:

1. Make the invariants enforceable: fee idempotency, allocation capacity and
   determinism, upload identity, scoring evidence, result revisioning.
2. Make the asynchronous paths real: durable queues, priority, retries,
   dead-letter queues, outbox and inbox.
3. Make time testable: one simulated clock shared by every process.
4. Make failure visible: simulators with fault switches, an admin view of the
   outbox, events and audit rows, correlation ids on every request and job.
5. Make the scenarios executable: a deterministic memory suite and a live HTTP
   suite against the running system.
6. Put a working interface on the core: public result lookup, QR verification
   and one dashboard per role.
7. Package it so a reviewer with only Docker can run all of it.

The result is 18 memory scenarios, 13 live HTTP scenarios, 56 automated tests and
a scaled-down load test. Five scenarios are memory-only because reproducing their
scale over HTTP would take longer than the assessment window; this is stated
explicitly in section 8.

## 2. Derived requirements

The brief gives facts and complaints, not requirements. The table below turns
them into testable obligations.

| Area | Derived requirement | Evidence in the brief | Implementation |
| --- | --- | --- | --- |
| Exam fee | Charge the exam fee at most once per application, even with timeout, duplicate callback and a callback one hour later | Finance: gateway times out and sends the same callback twice; invariant 1 | Unique gateway payment id, serializable callback transaction, idempotent ledger, state transition to `fee_paid` |
| Objection fee | Charge per objection; a second objection is a legitimate second payment | Finance: objections cost 100 per question | Payment purpose and objection id separate from the exam payment; multiple objection payments allowed |
| Refund | Refund an upheld objection exactly once | Invariant 1 | Unique `objectionId` on `FeeRefund`; replay returns the original refund |
| Allocation capacity | Never allocate more candidates to a centre and shift than it has seats | Controller; invariant 2 | Capacity counters in the pure allocator; database unique allocation per application |
| Accessibility | Meet ground-floor and scribe needs before general candidates consume those seats | Controller; invariant 2 | Accessibility candidates placed first; reserved subsets of total seats |
| Fairness | Allocate by district preference, then application time | Facts and constraints | Preference rank outer loop, application time then id inner order |
| Determinism | Rerunning allocation on the same data produces exactly the same result | Controller; invariant 3 | Stable ordering, input hash stored on the run, no random tie-breaks |
| One seat | Each candidate holds exactly one seat across reruns | Invariant 3 | `Allocation.applicationId` unique; rerun updates in place |
| Centre cancellation | Move only the candidates of the cancelled centre; reissue cards; invalidate old cards; notify once | Scenario 3 | Cancellation event, scoped reallocation, card versioning, notification dedupe |
| Admit card identity | One current card per candidate, with a QR that anyone can verify | Facts and constraints; invariant 8 | Card version, signed token containing card id and version, database status check on verify |
| Card priority | A reissued or photo-updated card must overtake a bulk run | Priorities section | Priority 10 bulk, 100 photo update, 200 reissue |
| Upload identity | A sheet is never lost or scored twice, however often it is uploaded | Scanning agency; invariant 4 | Sheet id plus checksum, idempotent batch ingest, resumable chunk state |
| Corrupt sheets | Unreadable sheets go to human review without blocking the batch | Scenario 8 and 16 | Review-required status, separate queue, batch continues |
| Attendance | A late or out-of-order absence flags an already-scored sheet instead of silently scoring it | Scenario 15 | Attendance upsert, conflict flag, review restoration path |
| Scoring | 150 questions, +1 correct, -0.25 wrong, 0 blank; multi-answer accepts any listed answer; dropped question gives everyone +1 | Facts and constraints; subject experts | Pure scoring function with accepted-answer sets and dropped-question handling |
| Scored evidence | Every mark traces to its sheet, key version and normalisation version | Invariant 5 | Foreign keys on score rows; explanation endpoint compares score history |
| Key revision | A revised key rescores every affected sheet and recomputes normalisation | Scenario 10 and 11 | Versioned answer key, rescore job, new normalisation version |
| Merit | Rank by normalised marks, then fewer wrong, then earlier date of birth | Facts and constraints | Deterministic comparator with application id as the final stable tie-break |
| Publication | Publish only when every sheet is scored against the final key; nobody sees a result before the announced minute | Chairman; invariant 6 | Publication blockers, latest announced revision, shared clock check before cache or database read |
| Corrections | A correction is a new numbered revision with a reason, visible to candidates and affected departments | Chairman; invariant 7 | Immutable result revisions, revision reason, explanation endpoint, department campaign per revision |
| Notification reach | Every candidate is notified on at least one channel; no duplicate on the same channel | Invariant 9; scenario 13 | Dedupe key per application, channel, template and revision; SMS to WhatsApp fallback |
| Department delivery | Signed notifications, including recovery after an endpoint is down for a day | Recruiting departments; scenario 14 | HMAC-SHA256 payload, stored signature, queue retries plus a PostgreSQL-backed long-retry sweeper |
| Time | Publication minute and deadlines can be tested without waiting | Architecture section | One `SystemClock` table read by every process; admin set/advance/reset |
| Tracing | One id follows a request, job and event across services | Architecture section | Correlation middleware, job/event correlation id, audit/outbox rows |
| Read models | Result lookup and QR verification stay up when scoring is down | Scenario 12 | Result rows and cards are persisted; gateway reads them without calling scoring |
| Object storage | Sheet images and admit card PDFs live outside the database | Architecture section | S3 API, object keys stored in PostgreSQL, checksums |
| Privacy | Nobody sees another candidate's personal details or answer sheet | Invariant 10 | JWT roles, ownership checks, required date of birth on result lookup, masked name on QR verify |

## 3. Conflicts and open questions

The brief is intentionally contradictory in places. These are the decisions that
resolve the contradictions.

| Topic | Competing positions | Decision | Rationale |
| --- | --- | --- | --- |
| One seat versus three shifts | Invariant 3 says one seat; the exam has three shifts over two days | Each application is tied to one shift and allocated exactly once. The unique constraint is global on `applicationId`, not per shift | A candidate writes one paper. Allocating the same person to three shifts would violate one seat and create three admit cards |
| Accessibility seats | Reserve extra seats, or keep total capacity fixed | Reserve accessible and scribe seats inside the declared total. Accessibility candidates are placed first; a general candidate can use a reserved seat only after all accessibility candidates are placed | Adding seats would make a centre exceed the capacity the controller promised |
| Fee callback versus status query | Gateway callback and status query disagree | The callback is authoritative for this build because it carries the application, amount and outcome. The unique gateway payment id makes repeated callbacks idempotent. A status query is not wired as a second writer | Two independent writers without a reconciliation protocol would reintroduce double charging. The gap is listed in section 9 |
| Late failure after success | A failure callback arrives after a success | Keep the success; return `duplicate` for the late failure | A late failure must never undo money already confirmed |
| Objection fee duplicates | Treat every second payment as a duplicate | Only the exam fee is once per application. Objection payments are per objection and may repeat | One objection costs 100; five objections legitimately cost 500 |
| Result minute versus corrections | Go live exactly once, but corrections must be visible | Publication and each correction are separate numbered revisions with their own `announcedAt`. Public reads always serve the latest announced revision | The exact minute is preserved for each revision without mutating history |
| Late attendance versus published result | Attendance must block scoring, but it can arrive after publication | A late absence flags the sheet and blocks or revises the result rather than silently changing a published mark. The correction path creates a revision | Invariant 7 forbids silent changes |
| Notification reach versus duplicates | Retry until reached, but never duplicate | Deduplicate at the notification row, not at the vendor. SMS drop creates one WhatsApp fallback row with its own dedupe key | The vendor may be lossy; the database remains the source of truth |
| Department push versus outage | Deliver immediately, but an endpoint may be down for a day | Persist the signed payload, retry with exponential backoff, and sweep due rows from PostgreSQL | Queue TTL retries alone cannot cover a day-long outage |
| Strict data ownership versus one database | No service reads another's database, but the assessment runs one PostgreSQL instance | Logical ownership per service, no cross-service writes, but some read joins and the gateway read model read shared tables | Separate database servers would add operational weight without proving the invariants. Section 9 states the production path |
| Nine lakh scale versus a laptop | Test the real scale, but finish in the assessment window | Test 6,000 allocations, 12,000 objections, 3,000 review sheets and a 2,417-request load test. Extrapolate honestly in `docs/operations.md` | The algorithms and failure paths are exercised; the deployment is deliberately scaled down |
| Read model freshness versus exact minute | Cache for result day, but never serve early | Check the announced minute before reading the cache. Key the cache by revision and date of birth, with a 60-second TTL | A new revision naturally moves readers to new keys; an early request never reaches the cache |

## 4. Architecture

```mermaid
flowchart TB
    subgraph EDGE["Browser and edge"]
        WEB["React + Vite + Astryx"]
        NGINX["nginx :8080<br/>SPA + same-origin proxy"]
    end

    subgraph APP["Synchronous services"]
        API["Gateway :4000"]
        APPLICATIONS["Applications :4101"]
        EXAM["Exam :4102"]
        SCORING["Scoring :4103"]
        NOTIFICATIONS["Notifications :4104"]
    end

    subgraph ASYNC["Asynchronous"]
        WORKER["Workers :4300"]
        MQ[("RabbitMQ 4")]
    end

    subgraph DATA["State"]
        PG[("PostgreSQL 16")]
        REDIS[("Redis 7")]
        S3[("S3Mock / S3")]
    end

    SIM["Simulators :4200"]

    WEB --> NGINX --> API
    API --> APPLICATIONS
    API --> EXAM
    API --> SCORING
    API --> NOTIFICATIONS
    API --> PG
    API -.-> REDIS
    APPLICATIONS --> PG
    EXAM --> PG
    SCORING --> PG
    NOTIFICATIONS --> PG
    APPLICATIONS --> MQ
    EXAM --> MQ
    SCORING --> MQ
    NOTIFICATIONS --> MQ
    MQ --> WORKER
    WORKER --> PG
    WORKER --> EXAM
    WORKER --> SCORING
    WORKER --> NOTIFICATIONS
    WORKER --> S3
    EXAM --> S3
    SCORING --> S3
    APPLICATIONS --> SIM
    NOTIFICATIONS --> SIM
    WORKER --> SIM
```

### Why these boundaries

The split follows the brief's ownership rule and the failure domains, not the
screen layout.

- **Applications** changes money and application state. It is the only writer of
  the fee ledger. Its transaction boundary is the fee callback.
- **Exam** changes seats and cards. Allocation is a pure function, so it can be
  tested without HTTP or a database, and the service only persists the result.
- **Scoring** changes marks and results. It owns keys, sheets, scores,
  normalisation and result revisions. This is the largest service because those
  data are tightly coupled by the evidence chain required by invariant 5.
- **Notifications** owns delivery attempts and dedupe. Vendor behaviour changes
  independently of marks and money, so it is a separate failure domain.
- **Gateway** is deliberately thin: authentication, public read models, admin
  views and reverse proxying. It does not implement domain writes. A BFF that
  duplicated fee or scoring logic would create a second source of truth.
- **Worker** is one image with six consumer kinds. The queue is the scaling unit,
  not the process name. `WORKER_KINDS` lets an operator run a dedicated admit
  card worker or six identical general workers.
- **Simulators** are a separate process because they must be killable and
  misbehaving without taking the platform down.

### Event and command flow

| Flow | Synchronous step | Event or job | Asynchronous step |
| --- | --- | --- | --- |
| Apply and pay | Candidate submits, gateway calls applications | `application.submitted`, `application.fee.confirmed` | Outbox publishes; consumers can react without blocking the callback |
| Allocate | Controller calls `POST /allocations/run` | `allocation.requested` | Worker runs the pure allocator, writes seats, emits `allocation.completed` |
| Generate cards | Controller or candidate requests a batch | `admitcard.batch.requested` or a priority job | Worker generates PDF, stores it in S3, emits `admitcard.generated` |
| Scan | Hub posts a batch | Scan job, then `sheet.uploaded` | Worker forwards to scoring, scoring deduplicates, queues scoring jobs |
| Score | Sheet arrives | `sheet.scored` | Score row stores sheet, key version and normalisation version |
| Revise key | Expert publishes a revision | `key.revised`, `rescore.requested` | Worker rescores the shift, recomputes normalisation, emits a revision |
| Publish | Controller publishes | `result.published` | Notifications fan out candidate and department campaigns |
| Correct | Controller publishes a new revision | `result.revised` | Candidates see why marks changed; affected departments are notified |

## 5. Service and worker boundaries

| Component | Responsibility | Owns | Publishes | Consumes |
| --- | --- | --- | --- | --- |
| Gateway | Auth, public results, QR verify, admin, proxy, result cache | No domain tables | Nothing | Nothing |
| Applications | Applications, fees, waivers, refunds, objection payments | Application, FeePayment, FeeRefund, FeeWaiver | `application.submitted`, `application.fee.confirmed`, `application.fee.waived`, `application.photo.updated`, `objection.filed`, `objection.resolved` | None directly; callbacks are HTTP |
| Exam | Shifts, centres, allocation, admit cards, attendance | Shift, Centre, AllocationRun, Allocation, AdmitCard, AdmitCardJob, Attendance | `allocation.completed`, `admitcard.generated`, `admitcard.reissued`, `admitcard.invalidated`, `attendance.recorded`, `centre.cancelled` | `allocation.requested`, `admitcard.batch.requested`, `rescore.requested` via worker |
| Scoring | Uploads, sheets, keys, scores, normalisation, results, objections | UploadBatch, Sheet, AnswerKey, Score, Normalisation, ResultRevision, ResultRow, Objection | `sheet.uploaded`, `sheet.corrupt`, `sheet.review.required`, `sheet.scored`, `key.published`, `key.revised`, `result.published`, `result.revised`, `merit.rebuild.requested` | Scan jobs, scoring jobs, rescore jobs |
| Notifications | Candidate and department delivery | Notification, Department, Post, DepartmentNotification | `notification.sent`, `notification.failed`, `department.notification.requested`, `department.notification.delivered` | `result.published`, `result.revised`, `notification.requested`, `merit.rebuild.requested` |
| Worker | Queue consumer runtime | No tables of its own; calls service use cases | Whatever the use case emits | Six durable work queues |
| Simulators | Fault injection and fake external systems | In-memory vendor, payment and delivery state | None | HTTP from services |

## 6. Decision records

### DR-001: PostgreSQL with Prisma and committed SQL migrations

- **Context:** The invariants involve money, capacity and evidence chains.
  Several writers race on the same rows.
- **Decision:** PostgreSQL 16 is the system of record. Prisma defines the schema;
  every migration is committed as SQL. Critical transitions use transactions,
  unique constraints, `SERIALIZABLE` isolation where money is involved, and
  `FOR UPDATE SKIP LOCKED` for the outbox.
- **Consequences:** Strong constraints and mature locking. Prisma's type safety
  catches schema drift at build time.
- **Alternatives:** A document store would make the fee and allocation
  invariants harder to enforce atomically. Drizzle is viable but Prisma's
  migration workflow and relation types were faster to use correctly.

### DR-002: RabbitMQ for the broker

- **Context:** The platform needs durable work queues, independent worker
  scaling, priority, delayed retries and dead-letter routing. Multiple services
  must consume the same event without coordinating.
- **Decision:** RabbitMQ 4 with a durable topic exchange, one durable queue per
  consumer and event type, durable work queues with `maxPriority: 10`, per-attempt
  TTL retry queues and a DLQ per work queue. Publisher confirms are enabled.
- **Consequences:** Mature routing and management UI. Priority is native.
  Retries use queues rather than an in-process timer, so a restart does not lose
  the delay. The operational cost is one more stateful service.
- **Alternatives:** Redis Streams is lighter but its consumer-group and
  dead-letter semantics are weaker for this workload. Kafka is excellent for
  replay and throughput but heavier for priority work queues and per-message
  delayed retries. SQS is managed but not local-first and not S3-compatible
  infrastructure.

### DR-003: Transactional outbox

- **Context:** A service must never persist a change and then fail to announce
  it, or announce a change it did not persist.
- **Decision:** State changes and events are written in the same PostgreSQL
  transaction. A dispatcher claims rows atomically with a 60-second lease and
  publishes them. The dispatcher evaluates eligibility against the simulated
  clock, not wall time.
- **Consequences:** Publishing is at-least-once, so consumers must be idempotent.
  A crash can delay an event but cannot create a false announcement.
- **Alternatives:** Publishing inside the request is simpler but creates the
  dual-write problem. Change data capture is a production-grade alternative but
  adds infrastructure that the assessment does not need.

### DR-004: Inbox and idempotent handlers

- **Context:** At-least-once delivery, duplicate callbacks and retries are normal.
- **Decision:** Consumers record `(consumer, eventId)` in an inbox table and skip
  events they have processed. The unique constraint is the source of truth; a
  race that loses the insert is treated as success. Fee callbacks use the gateway
  payment id as the idempotency key. Refunds use the objection id.
- **Consequences:** Handlers must be safe to call twice. Every scenario injects a
  duplicate to prove this.
- **Alternatives:** Assuming exactly-once delivery is not defensible across
  process crashes.

### DR-005: Deterministic allocation

- **Context:** Capacity, accessibility and determinism must hold under reruns and
  centre cancellation.
- **Decision:** The allocator sorts by application time and application id,
  places accessibility candidates first, iterates district preferences in order,
  and updates the existing allocation for a rerun instead of creating a second
  seat. The input hash is stored on the run.
- **Consequences:** The same input produces the same output, and an operator can
  prove the input did not change. A cancelled centre only reallocates its own
  candidates.
- **Alternatives:** Random assignment or database row order would not be
  reproducible.

### DR-006: Versioned keys, normalisation and results

- **Context:** Invariants 5 and 7 require every mark to be explainable and every
  correction to be visible.
- **Decision:** Answer keys, normalisation and results are versioned rows. A key
  revision creates a new key version and rescores affected sheets. A publication
  or correction creates a numbered result revision with a reason. Old rows are
  never mutated. Score rows reference the sheet, key version and normalisation
  version that produced them.
- **Consequences:** The explanation endpoint can show the old and new marks and
  the questions that changed. The cost is more rows and a rebuild path, both
  intentional.
- **Alternatives:** Overwriting scores would make corrections invisible and
  break the audit trail.

### DR-007: S3-compatible object storage

- **Context:** Sheet images and admit card PDFs are large binary objects.
- **Decision:** Use S3Mock locally and any S3-compatible store elsewhere. The
  database stores object keys, checksums and metadata only. Path-style access is
  enabled for S3Mock.
- **Consequences:** The database stays small and backups are cheaper. A lost
  object is detectable by checksum but not reconstructible from the database.
- **Alternatives:** Storing blobs in PostgreSQL would simplify local setup but
  make the system harder to operate and scale.

### DR-008: Redis as a fail-open result cache

- **Context:** Result day expects 20 lakh lookups in the first hour. The result
  rows are immutable per revision.
- **Decision:** Cache successful public lookups in Redis under
  `result:v<revision>:<applicationId>:<dob>` for 60 seconds. Check publication
  visibility before the cache read. If Redis is down, fall through to
  PostgreSQL; readiness does not depend on Redis.
- **Consequences:** A new revision moves readers to fresh keys. A cache outage
  increases database load but does not take the public endpoint down.
- **Alternatives:** A CDN would be the production choice, but it complicates
  per-candidate date-of-birth checks. A read replica is complementary, not a
  replacement.

### DR-009: Simulated clock

- **Context:** The publication minute, retry backoff and deadlines must be
  testable without waiting.
- **Decision:** One `SystemClock` row is read by every process. Administrators
  can set, advance or reset it. Outbox eligibility, publication visibility and
  scheduled notifications use this clock.
- **Consequences:** A test can move from one minute before publication to the
  exact minute in one request. The clock is global state, so tests must restore
  it; the load test does this in a `finally` block.
- **Alternatives:** Injecting a clock per test is cleaner for unit tests but does
  not let a live reviewer reproduce the publication minute.

### DR-010: One worker image, six consumer kinds

- **Context:** Six queues need independent scaling, but six nearly identical
  Docker images would duplicate build and deployment logic.
- **Decision:** One runtime image. `WORKER_KINDS` selects the consumers. The
  default worker consumes all six; an operator can start a second container with
  only `admitcard` to isolate urgent card work.
- **Consequences:** Scaling is a compose command. A bad image affects every kind,
  so the queue-level dead-letter and restart behaviour matters.
- **Alternatives:** A separate deployment per worker kind is the production
  shape; the image and consumer code already support it.

### DR-011: Two test modes

- **Context:** Some scenarios need thousands of records and deterministic fault
  injection; others need to prove the real HTTP, database, broker and object
  storage path.
- **Decision:** Keep a pure domain and in-memory suite for exhaustive, seeded
  scenarios, and a live HTTP suite for the end-to-end path. Both write a JSON
  report. The live suite uses the real RabbitMQ, PostgreSQL and S3Mock.
- **Consequences:** The memory suite runs in seconds and covers 18 scenarios.
  The live suite covers 12 and is slower but proves the wiring.
- **Alternatives:** Only HTTP tests would be too slow for 12,000 objections.
  Only unit tests would not prove the broker or the database constraints.

### DR-012: Privacy by default

- **Context:** Invariant 10 forbids exposing another candidate's details.
- **Decision:** Public result lookup requires application id and date of birth.
  A missing date returns `400`; a mismatch returns the same `404` as an unknown
  application. QR verification returns a masked name, card version, centre,
  shift and seat, never the full application or answer sheet. Candidate routes
  check ownership.
- **Consequences:** A reviewer must supply the date of birth. The load test reads
  the seeded dates once through an authenticated staff route, then drives only
  the public endpoint.
- **Alternatives:** Application id alone is convenient but leaks names and marks.

### DR-013: Gateway proxy, not a duplicated BFF

- **Context:** The browser needs one origin and the services need to stay
  independently callable.
- **Decision:** The gateway authenticates, serves public and admin read models,
  and proxies every domain prefix to the owning service. It does not duplicate
  domain writes.
- **Consequences:** There is one place to enforce CORS and authentication, and
  services remain directly testable. The proxy adds one network hop.
- **Alternatives:** A full BFF would reduce round trips but create a second
  implementation of the domain.

## 7. Invariant coverage

| Invariant | Mechanism | Evidence |
| --- | --- | --- |
| 1. Fee once, refund once | Unique gateway payment id, unique objection refund, serializable callback, idempotent ledger | Domain fee tests, scenario 1, scenario 9 |
| 2. No overfilled centre | Pure capacity counters, accessible reserves, database uniqueness | Allocation tests, random invariant test, scenarios 2 and 3 |
| 3. One seat, deterministic rerun | Unique `applicationId`, stable sort, input hash | Scenario 2, allocation property tests |
| 4. Sheet never lost or double-scored | Sheet id and checksum identity, resumable batch, idempotent ingest | Scenarios 7, 8 and 16 |
| 5. Mark traces to evidence | Score links the sheet and key version; the result row links the key and normalisation versions | Scoring tests, explanation endpoint, scenarios 10 and 18 |
| 6. Publish only when ready, never early | Publication blockers, latest announced revision, shared clock | Scenario 12, result readiness endpoint |
| 7. No silent result change | Immutable numbered revisions with reasons | Scenarios 10, 14 and 18 |
| 8. Invalid cards show invalid | Card status, versioned QR token, database check on verify | Scenarios 3 and 5 |
| 9. Every candidate reached once | Dedupe key, SMS to WhatsApp fallback, campaign idempotency | Scenario 13, notification tests |
| 10. No cross-candidate exposure | JWT roles, ownership checks, required date of birth, masked QR | Privacy tests, public endpoint checks |

## 8. Scenario status

`npm run scenario -- --mode=memory` runs all 18 scenarios against the pure domain
and in-memory bus. `npm run scenario -- --mode=http` runs the live subset against
the Docker stack.

| # | Scenario | Memory | Live HTTP | Main checks |
| --- | --- | --- | --- | --- |
| 1 | Payment timeout, duplicate success callback and late callback | Pass | Pass | One successful exam payment, duplicate no-op, late callback accepted |
| 2 | Allocation of 6,000 candidates is capacity-safe and deterministic | Pass | Pass | No overfill, accessibility met, identical rerun |
| 3 | Centre cancellation moves only its candidates and invalidates old cards | Pass | Not run | Scoped moves, card reissue, one notification |
| 4 | Admit card generation resumes after a killed worker without gaps | Pass | Pass | No gaps, no duplicates, version continuity |
| 5 | Photo update regenerates one card ahead of bulk work | Pass | Pass | Only one card changes, priority wins |
| 6 | Thousands of status reads during generation stay consistent | Pass | Pass | Stable status, no errors, old QR invalid after reissue |
| 7 | Interrupted upload resumes and a duplicate batch is idempotent | Pass | Pass | Resume offset, one sheet row, one score |
| 8 | 3,000 unreadable sheets are reviewed while the rest scores | Pass | Pass | Review isolation, batch progress |
| 9 | 12,000 objections are paid once and upheld refunds happen once | Pass | Not run | One refund per upheld objection, replay no-op |
| 10 | Revised key changes four questions, rescores and explains marks | Pass | Pass | Every affected sheet rescored, marks and reasons visible |
| 11 | A scoring worker crash mid-rescore resumes without duplicates | Pass | Not run | Checkpoint resume, no duplicate score rows |
| 12 | Results go live at the announced minute for every reader | Pass | Pass | 425 before, 200 at the minute, stable revision, DOB required |
| 13 | 9,000 SMS at 100/s with 2% drops reach everyone exactly once | Pass | Pass | Fallback reaches dropped recipients, no duplicate channel |
| 14 | Corrected normalisation publishes a revision and retries a down department | Pass | Not run | Ranks change, revision visible, department retried |
| 15 | Late attendance flags an uploaded sheet as absent instead of scoring it | Pass | Pass | Late absence flags, sheet not scored, restoration path |
| 16 | A corrupt sheet enters review without blocking the batch | Pass | Pass | Corrupt isolated, rest of batch usable |
| 17 | Old and new consumers handle v1 and v2 events together | Pass | Not run | Upcast, unknown fields tolerated, no consumer crash |
| 18 | The merit list rebuilds from history and matches exactly | Pass | Pass | Rebuild equals published rows |

Final run:

- Memory: 18/18 scenarios, 114/114 checks.
- Live HTTP: 13/13 scenarios, 138/138 checks.
- Domain and broker tests: 56 passed.
- Load test: 1,390 requests, 0 errors, 125.4 requests per second, p50 127.7 ms,
  p95 281.0 ms, p99 370.2 ms.

The memory-only scenarios are not hidden failures. Scenario 9 creates 12,000
objections and scenario 11 simulates a mid-rescore crash; both are covered by the
pure domain suite and would take too long to drive through HTTP in the assessment
window. Scenario 14's long department retry is implemented by the worker sweeper
and covered by the domain test; the live suite does not keep a department down for
a day.

## 9. Known bugs and limitations

These are the gaps a reviewer should know before probing the system.

1. **The public review URL is a proxy, not an always-on host.** The Docker stack
   runs on the review machine at `http://127.0.0.1:8080`, and a Cloudflare Worker
   provides the stable HTTPS front door at
   `https://parikshahub.kp489292.workers.dev`. The URL is online only while the
   stack, the WSL keep-alive and the tunnel are running. A persistent deployment
   needs a VM or container host; Workers and Pages cannot run PostgreSQL,
   RabbitMQ, Redis or the Node services. The walkthrough video is still an
   external submission artefact.
2. **One PostgreSQL instance, logical ownership.** Services do not write each
   other's tables, and cross-service lookups use internal HTTP directories
   (`/internal/applications/*` and `/internal/results/*`), while the gateway
   still reads shared tables for its public result read model and admin views.
   Production would split schemas or databases and enforce grants. The
   assessment optimises for a one-command local stack.
3. **Payment status query is not wired.** The callback is the only writer of
   payment outcome. A production gateway integration needs a reconciliation job
   that compares callback and status-query views and resolves disagreement
   without creating a second success.
4. **Notification delivery is simulated and finite.** Candidate notifications
   now use a PostgreSQL-backed recovery sweeper (`sweepPendingNotifications` on
   a 5-second interval) plus WhatsApp/SMS fallbacks and async delivery receipts,
   while department deliveries retry up to 20 attempts with exponential backoff.
   In production, prolonged external vendor outages still require DLQ replay
   and provider-specific webhook reconciliation.
5. **Department selections are simplified.** The campaign takes the top 200
   result rows and slices them by post vacancy count. It does not implement
   reservation categories, post-specific eligibility or multiple posts per
   candidate.
6. **Scale is simulated.** The seed has 120 applications and 90 sheets. Large
   scenarios run in memory with generated data, not in the Docker deployment.
7. **No tracing backend.** Correlation ids are persisted and forwarded, but no
   Jaeger, Tempo or OpenTelemetry collector is bundled.
8. **No authentication lifecycle.** JWTs are signed and verified; there is no
   refresh token, revocation list, password reset or MFA.
9. **PDFs are minimal.** Admit cards are generated as simple PDFs with the
   required fields and QR token, not a pixel-perfect board template.
10. **Notification delivery is simulated.** No real SMS, WhatsApp or email
    provider is called; the simulator records messages and costs.
11. **Single shared clock.** The simulated clock is global. Parallel reviewers
    can interfere with each other's publication tests; the load test restores it.
12. **No CI pipeline.** The repository contains the commands and reports, but no
    GitHub Actions workflow. The assessment runs them locally and in Docker.

## 10. What would change at production scale

- Split PostgreSQL by service or at least by schema with separate roles, and add
  read replicas for public result lookups.
- Replace the gateway's shared-table admin reads with service APIs or a dedicated
  read model fed by events.
- Put a CDN in front of static assets and public result responses, with a
  per-candidate token rather than a date of birth in a query string.
- Replace S3Mock with real S3 and lifecycle policies; add malware scanning and
  image validation before a sheet enters scoring.
- Move the worker kinds into separate deployments with independent autoscaling,
  and add queue-depth and age alerts.
- Add OpenTelemetry traces, structured logs with correlation ids and a metrics
  stack.
- Add a reconciliation job for payment callbacks versus status queries, and a
  ledger export for finance.
- Add reservation and eligibility rules to department selection.
- Run a real 9-lakh-card generation drill and a 20-lakh-lookup load test against
  the production topology; use the numbers in `docs/operations.md` as the model,
  not as a guarantee.

## 11. AI usage

AI coding tools were used extensively, which the brief allows. The judgement was
in choosing the invariants, the boundaries and the failure policy, and in
verifying every generated line.

Where AI helped:

- Scaffolding the monorepo, Prisma schema, Express services, React pages and
  Docker packaging.
- Drafting pure domain functions and property-style tests for allocation, fees,
  scoring and notifications.
- Generating the first version of the simulators, scenario runner and load test.
- Reviewing concurrency paths: outbox claims, inbox races, duplicate callbacks,
  cache fallback and shutdown order.
- Drafting this document and the event catalogue from the implementation.

How the output was checked:

- Every workspace builds with `tsc`; the web app builds with Vite.
- 56 automated tests pass.
- The 18-scenario memory suite passes with 114 checks.
- The 12-scenario live HTTP suite passes with 113 checks against the Docker
  stack, including RabbitMQ, PostgreSQL and S3Mock.
- The public result load test completes with zero errors.
- `astryx doctor --built apps/web` reports zero failures.
- The public pages, QR verification and all seven role dashboards were exercised
  in a browser.
- The source was read and corrected where the generated code was wrong; the
  outbox wall-clock bug, the non-atomic claim, the internal route ordering and
  the missing department sweeper are examples of issues found during that review.

AI output was treated as a draft, not as evidence. The evidence is the test and
scenario report in this repository.
