# ParikshaHub

ParikshaHub is an exam-lifecycle platform for the Saptagiri State Recruitment
Board, built for the Algohire Technologies Software Engineer (Full Stack)
take-home assessment. It covers applications, fees, centre allocation, admit
cards, answer-sheet scanning, scoring, answer-key objections, result
publication, department notifications and candidate notifications.

The implementation is a runnable, event-driven system: seven Node.js processes,
PostgreSQL, Redis, RabbitMQ and S3-compatible object storage, plus payment,
messaging, scanning and department simulators. Everything starts from a fresh
clone with one Docker command.

## Submission links

| Item | Link |
| --- | --- |
| Source repository | <https://github.com/mundrukrishnaprasad/parikshahub> |
| Public review deployment | <https://parikshahub.kp489292.workers.dev> |
| Live review build (local Docker) | <http://127.0.0.1:8080> |
| Walkthrough video | Add the video URL before submitting |

The public review deployment is a Cloudflare Worker reverse proxy to the Docker
stack running on the review machine. It gives the submission a stable HTTPS
hostname, but it is online only while that stack and its tunnel are running.
Workers and Pages cannot host PostgreSQL, RabbitMQ, Redis or the Node services,
so an always-on deployment needs a VM or container host with persistent storage.
The proxy source and operating steps are in `deploy/cloudflare`.

## Quick start

Prerequisite: Docker Engine or Docker Desktop with Compose v2. No Node.js
installation is required to run the platform, the tests, the scenario runner or
the load test.

```bash
docker compose up --build -d
```

The stack performs database migrations and seeds demo data before the services
start. Open <http://127.0.0.1:8080> when every container is healthy:

```bash
docker compose ps
```

To stop the stack:

```bash
docker compose down
```

To reset the database, object store and queues and start from the seed again:

```bash
docker compose down -v
docker compose up --build -d
```

The first build takes several minutes because it installs the npm workspace and
compiles every package, service and the web app.

### Demo logins

All demo users use the password `pariksha123`.

| Role | Email | What to try |
| --- | --- | --- |
| Candidate | `candidate@parikshahub.local` | Application, fee, admit card, result |
| Finance | `finance@parikshahub.local` | Payments, refunds, fee summary |
| Controller | `controller@parikshahub.local` | Clock, result publication, revisions, campaigns |
| Scanner | `scanner@parikshahub.local` | Upload batches and inspect ingest |
| Subject expert | `expert@parikshahub.local` | Answer keys and objections |
| Department | `department@parikshahub.local` | Selection notifications |
| Admin | `admin@parikshahub.local` | Stats, outbox, events, audit, clock |

Demo data includes 120 applications (`app_0001` to `app_0120`), six centres in
three districts, three shifts, 90 scored sheets and a result revision announced
at `2026-12-24T10:00:00Z`. The simulated clock starts at
`2026-12-05T09:00:00Z`, so the public result is hidden until an administrator
sets the clock. Sign in as `admin@parikshahub.local`, open Platform operations,
and set the clock to `2026-12-24T10:00:30Z`; the public lookup for `app_0001`
with date of birth `1991-02-02` then returns the published revision.

### Public result lookup

```bash
curl "http://127.0.0.1:8080/public/results/app_0001?dob=1991-02-02"
```

The `dob` query parameter is required. A missing date returns `400
dob_required`; a mismatched date returns the same `404` as an unknown
application so the endpoint does not confirm that an application id exists.

### QR admit-card verification

```bash
curl "http://127.0.0.1:8080/admitcards/app_0001/status"
```

The status response contains the QR token. Verify it without authentication:

```bash
curl "http://127.0.0.1:8080/public/verify?token=<qr-token>"
```

## Running tests, scenarios and the load test

All three run inside the same Docker image and the same compose network.

### Automated tests

```bash
docker compose --profile tools run --rm test
```

This runs the workspace test suite: domain invariants, fee arithmetic,
allocation, scoring, notifications and the in-memory broker.

### Scenario runner

Start the platform first, then run the live HTTP suite:

```bash
docker compose up -d
docker compose --profile tools run --rm scenario
```

The live suite drives the real gateway, applications, exam, scoring,
notifications and simulator services through HTTP. It injects payment, upload,
vendor and attendance faults and checks the resulting state.

The full deterministic suite runs in memory and does not need the stack:

```bash
npm run scenario -- --mode=memory
```

Other forms:

```bash
npm run scenario -- --mode=http
npm run scenario -- --mode=all
npm run scenario -- --scenario=10
```

The runner writes `scenario-report.json` and exits non-zero on any failure.

### Load test

With the stack running:

```bash
docker compose --profile tools run --rm loadtest
```

Or on the host:

```bash
npm run loadtest
npm run loadtest -- --concurrency=40 --duration=20
```

The load test drives only the public result endpoint. It briefly moves the
simulated clock past the announced minute and restores the original time even
when the run fails.

### Results from the final run

| Suite | Result | Detail |
| --- | --- | --- |
| Domain and broker tests | 56 passed | 50 domain, 6 broker |
| Memory scenarios | 18/18 scenarios, 114/114 checks | Deterministic, seeded fixtures |
| Live HTTP scenarios | 13/13 scenarios, 138/138 checks | Real services, RabbitMQ, PostgreSQL, S3Mock |
| Public result load test | 1,390 requests, 0 errors | 10 s, concurrency 20, 125.4 req/s, p50 127.7 ms, p95 281.0 ms, p99 370.2 ms |

The committed `scenario-report.json` is the combined memory and live run:
31/31 scenarios and 252/252 checks. The load test was run against the Docker
stack on a developer laptop. The numbers are a scaled-down measurement, not a
capacity claim for nine lakh candidates; `docs/operations.md` explains the
extrapolation and the first expected bottleneck.

## Scaling and failure drills

The worker service has no fixed container name, so Compose can scale it:

```bash
docker compose up -d --scale worker=3
docker compose ps
```

All replicas consume the same durable queues. RabbitMQ distributes deliveries
between them; prefetch limits keep one replica from hoarding work. The worker
kind list can be narrowed per replica with `WORKER_KINDS`, for example:

```bash
docker compose run -d --name parikshahub-admitcard-worker \
  -e WORKER_KINDS=admitcard worker
```

Kill one component and watch the rest recover:

```bash
docker compose kill worker
docker compose up -d worker
docker compose kill scoring
docker compose up -d scoring
```

Useful views while a drill runs:

- Worker queue counters: <http://127.0.0.1:4300/stats>
- RabbitMQ management: <http://127.0.0.1:15672> (`pariksha` / `pariksha`)
- Outbox status: `GET /admin/outbox`
- Recent events: `GET /admin/events`
- Platform counters: `GET /admin/stats`

## Architecture

```mermaid
flowchart LR
    subgraph BROWSER["Reviewer"]
        WEB["React + Vite + Astryx<br/>browser"]
    end

    subgraph EDGE["Edge"]
        NGINX["nginx :8080<br/>SPA + same-origin API proxy"]
    end

    subgraph GATEWAY["Gateway"]
        API["API service :4000<br/>JWT, public reads, admin, proxy"]
    end

    subgraph SERVICES["Domain services"]
        APPLICATIONS["Applications :4101<br/>applications, fees, refunds"]
        EXAM["Exam :4102<br/>allocation, admit cards, attendance"]
        SCORING["Scoring :4103<br/>uploads, keys, scores, results, objections"]
        NOTIFICATIONS["Notifications :4104<br/>candidate and department delivery"]
    end

    subgraph ASYNC["Asynchronous work"]
        WORKER["Workers :4300<br/>allocation, admit card, scan, scoring, notification, department"]
    end

    SIM["Simulators :4200<br/>payment, SMS, WhatsApp, email, hubs, departments"]

    PG[("PostgreSQL 16<br/>system of record")]
    REDIS[("Redis 7<br/>result cache")]
    MQ[("RabbitMQ 4<br/>events + work queues")]
    S3[("S3Mock<br/>sheet images, admit card PDFs")]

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

### Event flow: application to result

```mermaid
sequenceDiagram
    autonumber
    participant C as Candidate
    participant G as Gateway
    participant A as Applications
    participant X as Exam
    participant S as Scoring
    participant N as Notifications
    participant DB as PostgreSQL
    participant MQ as RabbitMQ
    participant W as Worker
    participant V as Simulators

    C->>G: Submit application and pay fee
    G->>A: POST /applications, /applications/:id/pay
    A->>V: Create payment intent
    V-->>A: Success callback, possibly duplicated or late
    A->>DB: Fee ledger + outbox event, one transaction
    A->>MQ: Dispatcher publishes application.fee.confirmed

    C->>G: Run allocation
    G->>X: POST /allocations/run
    X->>DB: Allocation run + outbox event
    X->>MQ: allocation.requested
    W->>DB: Claim job, allocate deterministically, write seats
    W->>DB: allocation.completed

    C->>G: Download admit card
    G->>X: POST /admitcards/batch
    X->>MQ: admitcard.batch.requested
    W->>DB: Generate PDF, version card, sign QR
    W->>S3: Store PDF
    W->>DB: admitcard.generated

    C->>G: Upload sheet batch
    G->>S: POST /uploads/batch
    S->>MQ: scan job
    W->>S: POST /internal/uploads/batch
    S->>DB: Deduplicate by sheet id, store image key
    S->>MQ: scoring job
    W->>S: Score against current key
    S->>DB: Score with sheet, key version and normalisation version

    C->>G: Publish result
    G->>S: POST /results/publish
    S->>DB: Result revision, rows, outbox event
    S->>MQ: result.published
    MQ->>N: Candidate campaign + department campaign
    N->>V: SMS, fallback WhatsApp
    N->>V: Signed department payload
```

### Correctness mechanisms

- **Transactional outbox.** A state change and the event it announces are
  written in one PostgreSQL transaction. A dispatcher publishes afterwards, so
  a crash can delay an event but cannot make the system announce a change that
  was not persisted.
- **Atomic outbox claim.** Seven processes run a dispatcher. Rows are claimed
  with `FOR UPDATE SKIP LOCKED` and a 60-second lease, so two dispatchers cannot
  publish the same row.
- **Inbox deduplication.** Consumers record `(consumer, eventId)` and skip work
  they have already done. Unique-violation races are treated as success.
- **Idempotent payments and refunds.** The gateway payment id and the objection
  id are the idempotency keys. A replay returns the original result.
- **Deterministic allocation.** Candidates are ordered by application time then
  id. Accessibility candidates are placed first. The input hash is stored with
  the run so a rerun can be compared exactly.
- **Immutable scoring evidence.** A score row references the sheet, the answer
  key version and the normalisation version. Rescoring creates new evidence
  instead of overwriting history.
- **Versioned results.** Every publication or correction is a numbered result
  revision with a reason. Public reads are pinned to the latest announced
  revision, and a correction never mutates an older revision.
- **Durable long retries.** RabbitMQ retry queues cover the first minutes.
  Department notifications additionally use a PostgreSQL-backed sweeper with
  exponential backoff, so an endpoint that is down for a day is retried later.
- **Fail-open cache.** Public result reads use a revision-keyed Redis cache with
  a 60-second TTL. Redis is never required for readiness; a miss or an outage
  falls through to PostgreSQL.
- **Simulated time.** Every deadline, publication minute and retry backoff reads
  the shared `SystemClock`, which administrators can set or advance.
- **Correlation identifiers.** Every HTTP request, job and event carries a
  correlation id that is forwarded across service calls and persisted on
  audit/outbox rows.

## Service and worker map

| Process | Port | Responsibility | Owns (tables) |
| --- | --- | --- | --- |
| Gateway | 4000 | Authentication, public result and QR reads, admin/clock, reverse proxy, result cache | Reads platform-wide for admin views |
| Applications | 4101 | Applications, fee ledger, waivers, refunds, objections payment | Application, FeePayment, FeeRefund, FeeWaiver |
| Exam | 4102 | Shifts, centres, allocation runs, admit cards, attendance | Shift, Centre, AllocationRun, Allocation, AdmitCard, AdmitCardJob, Attendance |
| Scoring | 4103 | Scan ingest, answer keys, scores, normalisation, results, objections | UploadBatch, Sheet, AnswerKey, Score, Normalisation, ResultRevision, ResultRow, Objection |
| Notifications | 4104 | Candidate campaigns, department campaigns, delivery state | Notification, Department, Post, DepartmentNotification |
| Worker | 4300 | Allocation, admit cards, scan forwarding, scoring/rescoring, candidate and department delivery | Writes through service use cases |
| Simulators | 4200 | Payment gateway, SMS/WhatsApp/email vendor, scanning hub, department receiver | Fault switches and in-memory vendor state |
| Web | 8080 | SPA and same-origin API proxy | None |

The services share one PostgreSQL instance in this assessment deployment, but
they do not read each other's tables. Cross-service work goes through HTTP
commands or broker events. The boundary is enforced by code review and by the
event contracts, not by separate database servers; `docs/solution.md` explains
why and what would change at production scale.

## Repository layout

```text
.
|-- apps/web/                  React + Vite + Astryx frontend
|-- services/
|   |-- api/                   Gateway, public reads, admin, proxy
|   |-- applications/          Applications and fees
|   |-- exam/                  Allocation, centres, admit cards, attendance
|   |-- scoring/               Uploads, keys, scoring, results, objections
|   |-- notifications/         Candidate and department campaigns
|   |-- worker/                Queue consumers
|   `-- simulators/            Payment, vendor, hub and department simulators
|-- packages/
|   |-- shared/                Event envelope, event types, queue names, retries
|   |-- domain/                Pure domain logic and invariants
|   |-- db/                    Prisma schema, migrations and seed
|   |-- bus/                   In-memory and RabbitMQ adapters, outbox/inbox
|   `-- platform/              Config, auth, HTTP, S3, clock and use cases
|-- tools/
|   |-- scenario-runner/       18 memory scenarios and 12 live HTTP scenarios
|   `-- loadtest/              Public result load generator
|-- deploy/nginx.conf          SPA fallback and API proxy
|-- deploy/cloudflare/         Public review Worker proxy
|-- docs/                      Solution, API, events and operations documents
|-- Dockerfile                 Multi-stage runtime and web images
`-- docker-compose.yml         Full platform, infrastructure and tooling
```

## Tech stack

| Layer | Choice |
| --- | --- |
| Frontend | React 19, Vite 8, TypeScript |
| UI system | Astryx 0.7 by Meta, neutral theme, per-component imports |
| Backend | Node.js 22, Express 5, TypeScript |
| Database | PostgreSQL 16, Prisma 6, SQL migrations |
| Cache | Redis 7, fail-open result cache |
| Broker | RabbitMQ 4, topic exchange, durable work queues, priority, TTL retries, DLQs |
| Object storage | S3Mock locally, S3-compatible elsewhere, path-style |
| Monorepo | npm workspaces |
| Container | Multi-stage Dockerfile, Docker Compose v2 |

### Frontend notes

- The web app uses `AppShell` and `LayoutContent` from Astryx and imports each
  component directly from its package path.
- The neutral theme is generated into `apps/web/src/astryx-themes.ts`.
- The Vite dev server binds to `127.0.0.1` and proxies every API prefix to the
  gateway.
- `npx astryx doctor --built apps/web` passes with zero failures.

## Configuration

Development defaults live in `.env`. Compose passes explicit production-mode
values to containers. Do not reuse these credentials outside local development.

| Variable | Default | Purpose |
| --- | --- | --- |
| `BUS_MODE` | `rabbitmq` in Docker, `memory` otherwise | Broker adapter |
| `DATABASE_URL` | `postgresql://pariksha:pariksha@127.0.0.1:5432/parikshahub` | PostgreSQL |
| `RABBITMQ_URL` | `amqp://pariksha:pariksha@127.0.0.1:5672` | RabbitMQ |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis |
| `S3_ENDPOINT` | `http://127.0.0.1:9090` | S3 API |
| `S3_BUCKET` | `parikshahub` | Bucket |
| `S3_FORCE_PATH_STYLE` | `true` | Required by S3Mock |
| `AUTH_SECRET` | local development value | JWT signing |
| `INTERNAL_TOKEN` | local development value | Service-to-service calls |
| `ADMIT_CARD_SECRET` | local development value | QR token signing |
| `DEMO_PASSWORD` | `pariksha123` | Seeded users |
| `OUTBOX_INTERVAL_MS` | `500` | Outbox dispatcher period |
| `WORKER_KINDS` | all six kinds | Which queues a worker consumes |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:4000` | Links in generated documents |
| `WEB_ORIGIN` | `http://127.0.0.1:5173` | CORS origin |

Container host ports:

| Component | Port |
| --- | --- |
| Web | 8080 |
| Gateway | 4000 |
| Applications | 4101 |
| Exam | 4102 |
| Scoring | 4103 |
| Notifications | 4104 |
| Simulators | 4200 |
| Worker | 4300 |
| PostgreSQL | 5432 |
| Redis | 6379 |
| RabbitMQ AMQP / management | 5672 / 15672 |
| S3Mock HTTP / HTTPS | 9090 / 9191 |

## Host development

Docker is still the recommended way to review the submission. For development:

```bash
npm install
docker compose up -d postgres redis rabbitmq s3mock
npm run db:deploy
npm run db:seed
npm run dev
```

`npm run dev` starts the Vite dev server on <http://127.0.0.1:5173>, the
gateway and all domain services, workers and simulators.

Common scripts:

| Command | Description |
| --- | --- |
| `npm run build` | Build every package, service, tool and the web app |
| `npm run typecheck` | Type-check all workspaces |
| `npm test` | Run automated tests |
| `npm run scenario -- --mode=memory` | Full deterministic scenario suite |
| `npm run scenario -- --mode=http` | Live HTTP scenario suite |
| `npm run loadtest` | Public result load test |
| `npm run db:deploy` | Apply committed migrations |
| `npm run db:seed` | Seed demo data |
| `npm run db:studio` | Open Prisma Studio |
| `npx astryx doctor --built apps/web` | Check Astryx usage |

## Documentation

| Document | Purpose |
| --- | --- |
| [`docs/solution.md`](docs/solution.md) | Derived requirements, conflicts, architecture, decision records, scenario table, limitations and AI usage |
| [`docs/openapi.yaml`](docs/openapi.yaml) | OpenAPI 3.1 specification for public, staff and department endpoints |
| [`docs/events.md`](docs/events.md) | Event envelope, every event type, queue topology, retry and dead-letter rules, department signature verification |
| [`docs/operations.md`](docs/operations.md) | Deployed topology, admit card release, result day, scaling, failure recovery, monitoring, cost and runbook |
| [`scenario-report.json`](scenario-report.json) | Combined memory and live scenario report from the final run |
| [`loadtest-report.json`](loadtest-report.json) | Public result load test report from the final run |
| [`docs/brief.txt`](docs/brief.txt) | Extracted assessment brief used to derive requirements |

## Security and privacy

- The demo passwords and secrets are development-only values and are clearly
  marked as such. No real personal data is present; all candidates are
  generated.
- Staff routes require a JWT with a role claim. Candidate routes additionally
  check that the actor owns the application.
- Public result lookup requires an application id and the candidate's date of
  birth. A missing or mismatched date does not reveal whether the application
  exists. QR verification returns a masked candidate name, never the full record
  or the answer sheet.
- Department payloads are signed with HMAC-SHA256 over the exact JSON body and
  verified with a timing-safe comparison by the receiver.
- Uploaded files go to object storage. The database stores object keys and
  checksums, not image bytes.

## Known limitations

The full list is in `docs/solution.md`. The main ones are:

- The assessment deployment is scaled down: 120 applications and 90 sheets,
  not nine lakh candidates. The domain algorithms are tested at 6,000
  candidates, 12,000 objections and 3,000 review sheets in memory.
- The public review URL is a Worker proxy to the Docker stack on the review
  machine, not an always-on host. The walkthrough video is still an external
  submission artefact.
- One PostgreSQL instance hosts all service schemas. Ownership is logical, not
  enforced by separate database roles.
- Department selection currently uses the top 200 result rows. A production
  build would compute selections per post and per reservation rule.
- Notification delivery is simulated; no real SMS, WhatsApp or email provider is
  called.
- Distributed tracing stops at correlation ids persisted on requests, events,
  audit rows and logs. No tracing backend is bundled.
