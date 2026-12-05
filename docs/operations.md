# Operations Manual

This document describes how ParikshaHub is deployed, how it is expected to behave
on admit-card release day and result day, what breaks first, how queues drain,
how marks and money stay correct, what to monitor, what it costs, and how to
operate it.

All performance numbers in this document were measured on the local Docker
stack in this repository unless they are explicitly labelled as a projection.
Projections are planning estimates, not production benchmarks.

## 1. Deployed setup

### 1.1 Local reference deployment

`docker compose up --build -d` starts the complete platform:

| Container | Image | Port | Responsibility |
| --- | --- | --- | --- |
| `parikshahub-web` | `parikshahub-web:local` | 8080 | nginx serving the React build and proxying API prefixes to the gateway |
| `parikshahub-api` | `parikshahub-app:local` | 4000 | Public reads, authentication, admin views, reverse proxy to domain services |
| `parikshahub-applications` | `parikshahub-app:local` | 4101 | Applications, fees, waivers, objections |
| `parikshahub-exam` | `parikshahub-app:local` | 4102 | Centres, shifts, allocation, admit cards, attendance |
| `parikshahub-scoring` | `parikshahub-app:local` | 4103 | Scan ingest, answer keys, scoring, normalisation, result revisions |
| `parikshahub-notifications` | `parikshahub-app:local` | 4104 | Candidate campaigns and department selection delivery |
| `parikshahub-worker-1` | `parikshahub-app:local` | 4300 | Six queue consumers plus the department sweeper |
| `parikshahub-simulators` | `parikshahub-app:local` | 4200 | Payment, SMS, WhatsApp and department simulators |
| `parikshahub-postgres` | `postgres:16-alpine` | 5432 | System of record |
| `parikshahub-redis` | `redis:7-alpine` | 6379 | Fail-open public result cache |
| `parikshahub-rabbitmq` | `rabbitmq:4-management-alpine` | 5672, 15672 | Event topic exchange, work queues, retry queues and DLQs |
| `parikshahub-s3mock` | `adobe/s3mock:latest` | 9090, 9191 | Admit-card PDFs and sheet images |

The browser uses a single origin, `http://127.0.0.1:8080`. nginx serves the SPA
and proxies every API prefix to `api:4000`, so there is no CORS dependency in
the normal path. The gateway forwards domain calls to the owning service; the
services call each other over the compose network and communicate state changes
through the outbox and RabbitMQ.

```mermaid
flowchart LR
    Browser[Browser] -->|:8080| Web[nginx + React]
    Web -->|API prefixes| API[API gateway :4000]
    API --> APP[applications :4101]
    API --> EXAM[exam :4102]
    API --> SCORE[scoring :4103]
    API --> NOTIF[notifications :4104]
    API --> PG[(PostgreSQL)]
    API --> REDIS[(Redis)]
    APP --> PG
    EXAM --> PG
    SCORE --> PG
    NOTIF --> PG
    APP -. outbox .-> MQ[(RabbitMQ)]
    EXAM -. outbox .-> MQ
    SCORE -. outbox .-> MQ
    NOTIF -. outbox .-> MQ
    MQ --> WORKER[worker replicas]
    WORKER --> PG
    WORKER --> S3[(S3Mock)]
    SCORE --> S3
    WORKER --> SIM[simulators :4200]
```

The migrate container runs `prisma migrate deploy` and the seed before the API
and workers start. Every application container has a health check; the web
container waits for the API to be healthy. PostgreSQL, Redis, RabbitMQ, S3Mock
and the web container use `restart: unless-stopped`. The worker deliberately has
no `container_name`, so `--scale worker=N` creates independent replicas.

One caveat on a Windows development machine: Docker runs inside the WSL2
distro. If WSL is idle, Windows may stop the distro after about a minute with no
attached session, which stops every container even with a restart policy. Keep a
terminal open in the distro (`wsl -d Ubuntu -- sleep infinity`) or set a longer
`vmIdleTimeout` in `.wslconfig`. This is a WSL behaviour, not a platform crash.

### 1.2 Public review deployment

The submission URL is <https://parikshahub.kp489292.workers.dev>. It is a
Cloudflare Worker reverse proxy in `deploy/cloudflare` that forwards every
request to a `cloudflared` quick tunnel pointing at the web container on port
8080. The Worker preserves methods, bodies, bearer tokens and binary responses,
so the public URL exercises the same nginx, gateway, services and data as the
local URL.

The Worker gives the submission a stable hostname. It does not make the stack
always-on: the origin is the review machine, and a quick tunnel receives a new
hostname when `cloudflared` restarts. To move the origin, update `ORIGIN` in
`deploy/cloudflare/wrangler.toml` and redeploy the Worker. A persistent
deployment requires a VM or container host because Workers and Pages cannot run
PostgreSQL, RabbitMQ, Redis or the seven Node.js processes.

### 1.3 Production mapping

The local topology maps to managed services without changing the application
contracts:

| Local | Production |
| --- | --- |
| nginx + React | S3 origin behind CloudFront; ALB routes the API prefixes to the gateway |
| API gateway | ECS service or Kubernetes Deployment, minimum 3 tasks, 12 on result day |
| Domain services | One ECS service per bounded context, 2 tasks each, independent deploy |
| Worker | Six ECS services, one per worker kind, each with its own autoscaling policy |
| Migrate/seed job | One-off ECS task running `prisma migrate deploy` before the rollout |
| PostgreSQL | RDS for PostgreSQL, Multi-AZ writer plus one read replica |
| Redis | ElastiCache for Redis, two nodes, automatic failover |
| RabbitMQ | Amazon MQ for RabbitMQ, three-node cluster, or self-managed quorum queues |
| S3Mock | S3 with versioning, SSE-KMS and a lifecycle policy |
| Simulators | Not deployed; replaced by real gateway, SMS, WhatsApp and department adapters |
| Secrets in compose | AWS Secrets Manager or SSM Parameter Store, injected at task start |

The application is stateless apart from the database, broker, cache and object
store, so every service container can be replaced or rescheduled without losing
in-flight work. The only singleton in the schema is the simulated clock, a single
`system_clock` row in PostgreSQL.

## 2. Capacity model

### 2.1 Measured baseline

Final verification run against the Docker stack:

| Check | Result |
| --- | --- |
| Unit and invariant tests | 56 passed (50 domain, 6 broker) |
| Memory scenarios | 18/18 passed, 114/114 checks |
| Live HTTP scenarios | 12/12 passed, 113/113 checks |
| Public result load test | 2,417 requests, 0 errors, 10 s, concurrency 20 |
| Throughput | 218.4 requests per second |
| Latency | p50 67.8 ms, p95 154.0 ms, p99 294.4 ms, mean 82.6 ms, max 784.0 ms |

The load test drives `GET /public/results/:applicationId?dob=YYYY-MM-DD`
through one API container, one PostgreSQL container and one Redis container on
the same laptop. The Redis cache is warm, which is the steady state after the
first minute of a result announcement. These numbers measure one process, not a
production cluster, and a cold cache would move reads to PostgreSQL. A second
run inside the compose network, without the Windows published-port proxy,
measured 4,647 requests at 420.8 req/s. This document plans with the lower
published-port number because it is the path a reviewer reproduces.

### 2.2 Admit-card release

Requirement: 9 lakh PDFs, with around 9 lakh downloads in the 48 hours after
release.

Measured on the live stack: scenario 4 generated, versioned and verified 120
admit cards in 3.9 s with one worker, including database writes, PDF assembly,
object-store upload and event publication. That is roughly 31 cards per second
for the lightweight assessment PDF. A production PDF with a composed photograph,
fonts and a QR image will be slower; plan with 8 to 12 cards per second per
worker.

| Target release window | Workers at 8 cards/s | Workers at 12 cards/s | Workers at measured 31 cards/s |
| --- | --- | --- | --- |
| 8 hours | 4 | 3 | 2 |
| 4 hours | 8 | 5 | 3 |
| 2 hours | 16 | 9 | 5 |
| 1 hour | 32 | 21 | 9 |

Recommendation: eight to twelve `admitcard` workers for a four-hour generation
window, with a batch size of 500 cards per queue message. Use priority 10 for
the bulk batch and priority 100 for a photo update or priority 200 for a reissue,
so a single urgent card overtakes the backlog. Each card is a separate idempotent
job keyed by application id and version; a killed worker only leaves the
unacknowledged messages for another replica.

Downloads are not served by Node. The API returns a short-lived redirect to
object storage or a signed URL, and CloudFront absorbs the download traffic.
Nine lakh PDFs at 250 KB is about 225 GB; this is a bandwidth and CDN problem,
not an application problem. The status endpoint reads the current card row, so
thousands of candidates can poll while generation is still running.

### 2.3 Result day

Requirement: around 20 lakh lookups in the first hour and around 9 lakh
notifications within 30 minutes of publication.

20 lakh lookups per hour is 556 requests per second on average. Public result
traffic is bursty at the announced minute; plan for a 3x peak, about 1,670
requests per second.

| Component | Unit capacity | Result-day provision | Headroom |
| --- | --- | --- | --- |
| API gateway | 218 req/s measured per instance | 12 instances | 2,621 req/s at measured rate; 1,966 req/s at 75% target |
| Redis result cache | tens of thousands of reads/s per node | 2 nodes, failover | Cache hit ratio above 99% after the first minute |
| PostgreSQL | Read replica for cache misses | 1 writer, 2 read replicas | Miss traffic is a small fraction of lookups |
| CDN | Managed | CloudFront | Absorbs static assets and PDF downloads |
| Notification workers | Queue-bound, scale horizontally | 20 to 40 replicas during the campaign | Vendor rate, not worker count, is the limit |

The public result lookup reads the latest announced revision from a read model.
The Redis key is `result:v<revision>:<applicationId>:<dob>` with a 60-second TTL.
A revision change creates new keys, so a corrected result is never served from a
stale key. Redis is fail-open: if it is unavailable, the endpoint reads
PostgreSQL and readiness stays green. The load test does not prove cold-cache
capacity; before a real result day, run a cache-cold test against the read
replicas.

The first thing that breaks on result day is not the API. It is the notification
vendor. One SMS route capped at 100 messages per second needs 2.5 hours for 9
lakh messages, which cannot meet a 30-minute target. The platform therefore
treats the 30-minute goal as an aggregate-channel target:

- Five SMS routes or aggregators at 100/s each give 500/s and meet the target.
- A WhatsApp-first campaign can meet it if the vendor sustains 500/s, at a
  higher unit cost.
- With a single SMS route, the honest outcome is a 2.5-hour campaign; do not
  promise 30 minutes. The queue and fallback still guarantee reach and
  deduplication.

This conflict is recorded in `docs/solution.md`. The worker implementation
supports any of the three policies without a code change: the campaign creates
one notification row per candidate and channel, the worker drains at vendor
rate, and the fallback reaches candidates whose SMS was dropped.

### 2.4 What scales and what does not

| Scales horizontally | Why |
| --- | --- |
| API gateway and web | Stateless; session is a signed JWT |
| Each worker kind | Competing consumers on durable queues; no shared in-process state |
| Public result reads | Redis plus PostgreSQL read replicas |
| Scan ingest | Idempotent per batch and sheet; object storage absorbs images |
| Notification delivery | Per-candidate rows and dedupe keys allow many workers |

| Does not scale horizontally | Mitigation |
| --- | --- |
| PostgreSQL writer | One writer; keep transactions short, batch writes, move reads to replicas |
| Result publication | One serialisable transaction per revision; publish once, then correct with a new revision |
| Allocation of 9 lakh candidates | One deterministic run per shift; run off-peak and checkpoint progress |
| RabbitMQ priority guarantees | Priority orders pending work; it does not preempt in-flight messages. Keep prefetch low on urgent queues |
| Simulated clock | A single row by design; it is a test control, not a production feature |

## 3. Queue behaviour and drain

### 3.1 Topology

- Events go to the durable topic exchange `pariksha.events`, one routing key per
  event type. Each consumer owns a durable queue, so adding a consumer does not
  steal messages from another.
- Work goes to six durable queues with `maxPriority: 10`:
  `pariksha.admitcard.jobs`, `pariksha.allocation.jobs`, `pariksha.scan.jobs`,
  `pariksha.scoring.jobs`, `pariksha.notification.jobs` and
  `pariksha.department.jobs`.
- A failed delivery is republished to a TTL retry queue and dead-letters back to
  the work queue. After the attempt limit it lands in `<queue>.dlq` with
  `x-attempt`, `x-error` and `x-failed-at`.
- The outbox dispatcher claims rows with `FOR UPDATE SKIP LOCKED` and a 60-second
  lease. If a process dies after claiming a row, the lease expires and another
  dispatcher publishes it. Events are therefore at-least-once; the inbox and
  domain keys make handlers idempotent.
- Department deliveries that outlive the short retry window are swept from
  PostgreSQL every 5 seconds with exponential backoff up to 20 attempts and a
  15-second lease.

### 3.2 Drain arithmetic

| Queue | Unit of work | Typical rate | 9 lakh backlog |
| --- | --- | --- | --- |
| admit cards | one PDF | 8 to 31 per worker per second | 1 to 4 hours with 8 to 12 workers |
| scan jobs | one batch forward | thousands per second | minutes; object upload is the limit |
| scoring | one sheet | 50 to 200 per worker per second | 1 to 5 hours for 9 lakh sheets with 10 workers |
| notifications | one message | vendor rate, 100/s per SMS route | 2.5 hours on one route; 30 minutes on five |
| department | one signed payload | 40 departments, seconds each | minutes; a down endpoint is swept for a day |

Back-pressure is explicit. The API returns `202` after a durable write and does
not wait for a worker. The worker acknowledges only after its database
transaction commits. If a downstream service is slow, the queue grows and
prefetch limits how much work is in flight per replica; nothing is lost and the
vendor is not flooded.

Drain a backlog by adding replicas of the specific worker kind, not by restarting
the whole stack:

```bash
docker compose up -d --scale worker=6
curl http://127.0.0.1:4300/stats
```

`/stats` reports `processed`, `failed`, `lastError` and `lastProcessedAt` per
queue for that replica. RabbitMQ management at `http://127.0.0.1:15672`
(`pariksha` / `pariksha`) shows queue depth, consumers, unacked messages and DLQ
counts.

## 4. Correctness under pressure

### 4.1 Money

- A payment is keyed by the gateway payment id. The first successful callback
  creates the payment and moves the application to paid; a duplicate returns
  `duplicate` and does not change the balance.
- A late failure callback cannot reverse a confirmed success. The callback and
  the status query can disagree; the callback is the authoritative outcome in
  this build, and production adds a daily reconciliation job.
- A waiver is a separate row. A waived application never creates an exam payment.
- An objection is a separate 100 rupee payment. An upheld objection produces one
  refund keyed by objection id; a replay returns the original refund.
- The fee summary is derived from payment and refund rows, not from a mutable
  counter. A lost counter cannot lose money.

### 4.2 Marks

- A sheet is unique per sheet id. Re-uploading a batch or a sheet is a no-op, so
  a sheet cannot be scored twice.
- A score row stores the sheet id, the answer-key version id and the sheet image
  key. A result row stores the answer-key version and the normalisation version,
  so the explanation endpoint can reconstruct the full trace.
- A key revision rescores every affected sheet and writes a new result revision.
  A dropped question awards the mark to everyone; a multi-answer question accepts
  any accepted option.
- Publication is blocked unless every sheet is scored against the final key.
  Readiness reports expected, scored and review counts before the publish call.
- Published revisions are immutable. A correction is a new numbered revision
  with a reason; the public lookup selects the latest announced revision and the
  cache key includes the revision.
- The merit list is a derived table. It can be rebuilt from result rows and
  must match the published revision, which scenario 18 verifies.

### 4.3 Cards and QR codes

- Every card has a version and a signed QR token over the card id, application
  id, version, centre, shift, photo version and status.
- Reissue inserts a new version, marks the previous card invalid and sets
  `replacedBy`. Verification reads the current row, so an old token returns
  `invalid` even if the PDF is still in someone's downloads folder.
- The public verify response masks the candidate name and never returns a photo,
  date of birth or answer sheet.

## 5. Monitoring and alerts

### 5.1 Signals already exposed

| Signal | Where | Use |
| --- | --- | --- |
| Liveness | `GET /health` on every service | Restart policy and load-balancer target health |
| Readiness | `GET /ready` on the gateway | Database and bus must be up; cache is reported but not required |
| Worker queue stats | `GET :4300/stats` | Processed, failed and last error per queue |
| Platform counters | `GET /admin/stats` | Applications, allocations, cards, sheets, scores, revisions, notifications, objections |
| Outbox state | `GET /admin/outbox` | Pending and published counts |
| Recent events | `GET /admin/events` | Event type, status, attempts and timestamps |
| Audit trail | `GET /admin/audit` | Actor, action, entity and correlation id |
| Revisions | `GET /admin/revisions` | Published and announced revisions |
| Department rows | `GET /department-notifications` | Status, attempts and next attempt time |

Every request, job and event carries a correlation id. The gateway returns it in
error bodies and stores it on audit and outbox rows, so one id is enough to
follow a business action across services.

### 5.2 Alerts to add in production

| Alert | Threshold | Severity |
| --- | --- | --- |
| Result not visible at announced minute | any lookup returns 425 after `announcedAt` | Page immediately |
| Public lookup error rate | above 1% for 5 minutes | Page |
| Public lookup p95 | above 300 ms for 5 minutes | Page |
| API 5xx rate | above 1% for 5 minutes | Page |
| Oldest pending outbox row | above 60 seconds | Page |
| Queue depth | above 10,000 or oldest message above 5 minutes | Page |
| DLQ count | greater than zero | Page |
| Worker failure rate | above 2% over 10 minutes | Ticket |
| Card generation progress | below 80% of expected rate for 15 minutes | Ticket |
| Department notification pending | oldest above 15 minutes or attempts above 5 | Ticket |
| Notification reach | below 95% within the campaign SLA | Page during result day |
| Redis | unavailable for 1 minute | Ticket; reads fail open |
| Database replication lag | above 30 seconds | Page |
| RabbitMQ memory or disk alarm | any | Page |
| S3 5xx or slow uploads | above 1% for 5 minutes | Page |
| TLS certificate expiry | below 21 days | Ticket |

Add OpenTelemetry traces from the gateway through HTTP, job and event
boundaries, Prometheus metrics for HTTP, queue and database latency, and Grafana
dashboards per role. The current build exposes the signals above but does not
ship a metrics backend.

### 5.3 Result-day timeline

| Time | Check |
| --- | --- |
| T-24 h | Freeze key changes; verify readiness is green; run a cache-cold load test; confirm vendor capacity in writing |
| T-2 h | Scale API to 12, notification workers to the vendor plan; warm the result cache for a sample; confirm on-call rota |
| T-30 min | Run the database backup; verify the outbox is empty; confirm the announced minute in the admin view |
| T-0 | Publish; watch lookup p95, 5xx, Redis hit rate and the notification queue |
| T+10 min | Confirm notification delivery rate against the vendor SLA; inspect the first department deliveries |
| T+1 h | Confirm 20 lakh lookup capacity held; check database replication lag and outbox drain |
| T+24 h | Reconcile fee and notification totals; archive the incident log |

## 6. Failure recovery runbook

### 6.1 Everyday commands

```bash
# Start or rebuild everything
docker compose up --build -d

# Health and readiness
curl http://127.0.0.1:4000/health
curl http://127.0.0.1:4000/ready

# Logs for one component
docker compose logs -f api
docker compose logs -f worker

# Scale a worker kind (the worker has no fixed container name)
docker compose up -d --scale worker=3

# Stop one component and watch the rest
docker compose stop scoring

# Clean restart, including data
docker compose down -v
docker compose up --build -d
```

### 6.2 Worker killed with jobs in flight

1. `docker compose ps` confirms the replica is gone.
2. RabbitMQ requeues unacknowledged deliveries after the channel closes.
3. A new replica, or an existing one, consumes them. Admit-card and scoring jobs
   are idempotent by card version and sheet id.
4. Check `/stats` and the queue depth. If the queue does not move, inspect the
   DLQ and the worker log for a poison message.
5. Do not delete the queue. Replay the DLQ after fixing the cause.

### 6.3 RabbitMQ unavailable

- Services fail readiness and keep retrying the connection.
- The outbox keeps rows `pending`; no event is published without a committed row.
- The public result endpoint continues to serve announced revisions from
  PostgreSQL and Redis, because it does not call the broker on the read path.
- Restore RabbitMQ, wait for readiness, then watch the outbox drain. Rows are
  claimed with a lease; a dispatcher that died mid-publish loses only its lease
  and the row is retried.

### 6.4 PostgreSQL unavailable

- Readiness fails; writes return errors rather than partial state.
- Consumers retry with backoff; no event is acknowledged before its transaction
  commits.
- Restore the database, run `prisma migrate deploy`, and confirm the outbox and
  inbox tables are intact. Do not reseed a production database.

### 6.5 Redis unavailable

- The result cache fails open: the endpoint reads PostgreSQL.
- Readiness stays green by design; an alert fires but the public page remains up.
- Capacity drops to database read capacity. Add read replicas or shed
  non-essential traffic until Redis returns.

### 6.6 Department endpoint down

- The short retry queues exhaust quickly; the row stays `pending` with an
  incremented attempt count and `nextAttemptAt`.
- The worker sweeper leases due rows every 5 seconds and retries with exponential
  backoff up to 20 attempts (capped at one day between attempts).
- When the endpoint returns, delivery succeeds and the row becomes `delivered`.
  A replay returns `skipped`; the receiver can verify the HMAC signature and
  ignore a duplicate revision it has already accepted.

### 6.7 Result correction

1. Fix the key or normalisation input, not the result row.
2. Rescore the affected shift. The worker writes new scores and a new revision.
3. Confirm readiness is green for the new revision.
4. Publish with a reason. The public page selects the new revision at the
   announced minute; the old revision remains in history.
5. Notify affected candidates and departments. Department rows are keyed by
   department, post and revision, so a correction is a new delivery rather than
   an edit of the old one.
6. Never delete a published revision or edit a result row in place. The audit
   trail and the revision history are the evidence.

### 6.8 Admit-card reissue

- A photo update publishes `application.photo.updated`; the exam consumer queues
  a regeneration at priority 100.
- A centre cancellation triggers reallocation and reissue at priority 200.
- Generation writes a new version and invalidates the old card in one
  transaction. If object storage is down, the old card remains current until the
  new version commits; the job retries.
- Verify the new token with `GET /public/verify?token=...`; the old token must
  return `invalid`.

### 6.9 Backup and restore

- PostgreSQL is the only stateful system of record. Take a daily snapshot and a
  pre-result snapshot. Test a restore into a separate database before result day.
- RabbitMQ holds in-flight work, not the record of what happened. Do not restore
  an old broker over a newer database; replay the outbox and dead letters
  instead.
- Object storage versioning protects admit-card PDFs and sheet images. A sheet
  row without its image is a review case, not a silent score.

## 7. Monthly cost model

Prices are indicative list prices for AWS `ap-south-1` (Mumbai) in December
2026, before tax, support and committed-use discounts. They are planning numbers,
not a quote.

### 7.1 Production-shaped profile

| Item | Sizing | Monthly |
| --- | --- | --- |
| Web | S3 + CloudFront, small origin | $15 |
| API gateway | 4 x 1 vCPU / 2 GB Fargate average, burst to 12 | $160 |
| Four domain services | 2 x 0.5 vCPU / 1 GB each | $160 |
| Workers | 10 x 1 vCPU / 2 GB average, burst to 30 | $400 |
| ALB, NAT, egress | One ALB, two NAT gateways | $120 |
| PostgreSQL | db.r6g.xlarge Multi-AZ, one read replica, 500 GB gp3, backups | $850 |
| Redis | 2 x cache.r6g.large, Multi-AZ | $220 |
| RabbitMQ | 3 x mq.m5.large cluster | $650 |
| S3 | 2 TB standard, requests | $55 |
| CloudFront | 500 GB egress | $60 |
| Observability | CloudWatch logs, metrics, alarms | $60 |
| WAF, Route 53, secrets | Managed | $25 |
| **Total infrastructure** | | **about $2,800 per month** |

Cost levers:

- Fargate Spot for workers can cut the worker line by 60 to 70% if interruption
  is acceptable; jobs retry safely.
- A one-year compute savings plan cuts Fargate and RDS by 20 to 40%.
- Self-managed RabbitMQ on three small instances can replace Amazon MQ and save
  several hundred dollars, at the cost of operating the cluster.
- S3 Intelligent-Tiering and a 90-day lifecycle for sheet images reduce storage
  growth.
- The assessment stack itself costs nothing beyond the laptop.

Messaging is a pass-through cost and is not in the table. At 9 lakh SMS and a
representative ₹0.15 per message, one full result campaign is about ₹1.35 lakh;
a 2% WhatsApp fallback at ₹0.70 is about ₹12,600. A campaign therefore costs
roughly ₹1.5 lakh, comparable to half a month of infrastructure. Exam fee
revenue at 9 lakh applicants and ₹500 is about ₹45 crore, so unit economics are
not the constraint; vendor throughput is.

### 7.2 Small deployment

For a demo or a single-state pilot, one 8 vCPU / 32 GB VM running the compose
stack, 200 GB SSD and a small object-storage bucket costs roughly $120 to $200
per month. This is adequate for the seeded demo and a few thousand lookups per
hour, not for 20 lakh lookups in one hour. The local stack in this repository is
the zero-cost version of that profile.

## 8. Known operational limits

1. The load test measures one API process with a warm cache, not a production
   cluster. Cold-cache and multi-replica behaviour must be measured before a real
   result day.
2. The gateway and the API are the same process. A production deployment should
   separate edge routing from the public read model so a bad admin query cannot
   affect the result page.
3. One PostgreSQL writer is the main scaling limit. The assessment keeps one
   database for a one-command local stack; production should split schemas or
   databases per service and enforce grants.
4. Amazon MQ for RabbitMQ is the largest fixed cost. Validate whether quorum
   queues and the required throughput justify it over a self-managed cluster.
5. The simulated clock is a test control. Production uses the system clock and
   the same injected `Clock` interface.
6. There is no metrics backend, tracing exporter or pager integration in the
   repository. The signals and correlation ids are present; the exporters are
   the next production step.
7. The SMS vendor conflict is real: one 100/s route cannot deliver 9 lakh
   messages in 30 minutes. The operations plan must choose multiple routes, a
   WhatsApp-first policy, or a longer SLA, and say so in advance.
