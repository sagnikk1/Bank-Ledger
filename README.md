# Backend Ledger

A double-entry financial transaction and distributed ledger backend built with Node.js, Express 5, MongoDB (multi-document ACID transactions), Redis, and BullMQ.

**Suggested GitHub Repository Description:** `Double-entry financial ledger backend with MongoDB ACID transactions, deterministic account locking, transactional outbox, BullMQ workers, and k6 benchmarks.`

![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-5.2-000000?logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-7.0%20Replica%20Set-47A248?logo=mongodb&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7%20%2B%20BullMQ-DC382D?logo=redis&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)

---

## Table of Contents

- [Project Overview](#project-overview)
- [Key Features](#key-features)
- [System Architecture](#system-architecture)
- [Technology Stack](#technology-stack)
- [Project Structure](#project-structure)
- [Installation and Setup](#installation-and-setup)
- [Environment Variables](#environment-variables)
- [API Documentation](#api-documentation)
- [Testing](#testing)
- [Performance and Benchmarks](#performance-and-benchmarks)
- [Engineering Decisions](#engineering-decisions)
- [Future Improvements](#future-improvements)

---

## Project Overview

Backend Ledger implements a core banking and payment ledger service where account balances are derived from immutable, append-only double-entry ledger records rather than mutable balance columns.

**Problems Solved:**
- **Race Conditions & Double-Spend:** Prevents concurrent transfers from the same account from overdrawing balances via deterministic `_id`-ordered account locking inside MongoDB replica-set transactions.
- **Floating-Point Precision Drift:** Stores exact integer paise (`amountPaise`) alongside rupee representations (`amount`) and rejects unrepresentable or over-precision amounts.
- **Duplicate Requests & Network Retries:** Enforces per-user idempotency keys with SHA-256 request fingerprinting, distinguishing safe replays (`200`) from payload conflicts (`409`).
- **Dual-Write Inconsistency:** Decouples financial commits from Redis/email side effects using the transactional outbox pattern, so notification or queue outages never roll back or block committed transfers.

---

## Key Features

- **Double-Entry Append-Only Ledger:** Every completed transfer and reversal writes balanced `DEBIT` and `CREDIT` entries in `ledgers`. Mongoose middleware guards reject document updates, replacements, deletes, and non-insert bulk writes on both `ledgers` and `auditevents`.
- **ACID Transfers & Deterministic Locking:** `POST /api/transactions` executes inside a MongoDB `session.withTransaction()` block, locking source and destination accounts in sorted `_id` order (`transferVersion` increment) to prevent deadlocks and serialize concurrent outgoing spends.
- **Idempotent Compensating Reversals:** `POST /api/transactions/:transactionId/reversal` creates a new `REVERSAL` transaction with compensating `CREDIT`/`DEBIT` ledger entries while preserving original records.
- **Transactional Outbox & BullMQ Workers:**
  - Financial controllers insert `outboxEvents` inside the same MongoDB transaction as ledger entries.
  - `outbox-dispatcher` claims batches with expiring leases and publishes stable MongoDB event IDs as BullMQ `jobId`s across three queues (`transaction-notifications`, `reversal-notifications`, `account-events`).
  - `notification-worker` claims `notificationDeliveries` leases with heartbeats and delivers emails via `mock`, `smtp`, or `gmail-oauth` Nodemailer transports.
- **Read-Only Ledger Reconciliation:** `GET /api/admin/reconciliation` and `npm run reconcile` verify 11 financial invariants (missing/duplicate/unbalanced ledger entries, invalid references, duplicate reversals, unauthorized negative balances, and unrepresentable balances) without mutating records.
- **HTTP & Input Hardening:** Helmet CSP headers, strict CORS origin allowlisting, origin-checked cookie CSRF protection, recursive NoSQL operator (`$`, `.`) rejection, tiered rate limiting (`300/min` API, `20/15min` auth), request correlation IDs (`X-Request-ID`), and credential/PII log redaction.
- **OpenAPI / Swagger UI:** Interactive API specification served at `/api-docs` and `/api-docs.json`.

---

## System Architecture

```mermaid
flowchart LR
    Client["Client / k6"] -->|"HTTPS / REST + JWT"| API["Express 5 API (server.js)"]
    API -->|"ACID Transaction (Ledger + Tx + Audit + Outbox)"| Mongo[("MongoDB 7 Replica Set")]
    Outbox["Outbox Dispatcher (worker:outbox)"] -->|"Poll & Lease Claim"| Mongo
    Outbox -->|"addBulk (jobId = eventId)"| Redis[("Redis 7 + BullMQ")]
    Worker["Notification Worker (worker:notifications)"] -->|"Consume 3 Queues"| Redis
    Worker -->|"Lease & Delivery State"| Mongo
    Worker -->|"mock / smtp / gmail-oauth"| Email["Email Transport (Nodemailer)"]
```

### Transfer & Outbox Data Flow

1. Client sends `POST /api/transactions` with `{ fromAccount, toAccount, amount, idempotencyKey }`.
2. API validates JWT ownership, input types, paise precision, and checks `(idempotencyUser, idempotencyKey)` with request fingerprint matching.
3. Inside `session.withTransaction()`:
   - Locks `fromAccount` and `toAccount` in deterministic `_id` order.
   - Aggregates `getBalancePaiseForAccount()` from `ledgers` using the covering index `ledger_account_balance_cover`.
   - Creates the `transaction`, balanced `DEBIT`/`CREDIT` `ledger` rows, `auditEvent`, and `outboxEvent`.
4. `outbox-dispatcher` polls `outboxEvents`, claims a batch with a lease token, publishes jobs to BullMQ with `jobId = eventId`, and marks events `PUBLISHED`.
5. `notification-worker` consumes jobs, acquires a `notificationDeliveries` lease, sends the email, and marks delivery `SENT`.

---

## Technology Stack

| Category | Technologies |
|---|---|
| **Runtime & Language** | Node.js 22, JavaScript (CommonJS) |
| **Web Framework** | Express `^5.2.1`, Swagger UI (`swagger-ui-express`) |
| **Database & ODM** | MongoDB 7.0 (Replica Set `rs0`), Mongoose `^9.1.5` |
| **Queue & Cache/Broker** | Redis 7 (`ioredis ^6.2.0`), BullMQ `^6.7.16` |
| **Security & Auth** | `jsonwebtoken`, `bcryptjs`, `helmet`, `cors`, `express-rate-limit`, `cookie-parser` |
| **Notifications** | `nodemailer` (`mock`, `smtp`, `gmail-oauth`) |
| **Testing & Benchmarking** | Node.js built-in test runner (`node --test`), `k6`, PowerShell |
| **Containers & CI** | Docker, Docker Compose, GitHub Actions (`.github/workflows/ci.yml`) |

---

## Project Structure

```text
backend-ledger-main/
├── .github/workflows/ci.yml       # CI pipeline: unit + integration tests + Docker build
├── benchmarks/                    # Isolated k6 load suite, query/queue probes, verify.js
│   ├── k6/                        # financial-workload.js, read-workload.js
│   ├── compose.yaml               # Isolated benchmark Compose stack (port 3200)
│   └── run-benchmarks.ps1         # Automated benchmark & invariant verification runner
├── docs/                          # Architecture, Phase 2-4 design & audit docs
├── scripts/                       # Workers, index migrations, reconciliation, integration tests
│   ├── outbox-dispatcher.js       # Standalone outbox poller & BullMQ publisher
│   ├── notification-worker.js     # Standalone BullMQ consumer & email sender
│   ├── reconcile-ledger.js        # Read-only CLI invariant checker
│   └── migrate-*.js               # Dry-run-first index migration scripts
├── src/
│   ├── config/                    # db.js, env.js, redis.js
│   ├── controllers/               # auth, account, transaction, admin controllers
│   ├── docs/openapi.js            # OpenAPI 3.0 specification
│   ├── middleware/                # auth, csrf, error, nosql-input, request-context, validation
│   ├── models/                    # user, account, transaction, ledger, auditEvent, outboxEvent, notificationDelivery, blackList
│   ├── queues/                    # BullMQ queue definitions (financial-notifications.js)
│   ├── routes/                    # Express route bindings
│   ├── services/                  # audit, email, notification-worker, outbox, outbox-dispatcher, reconciliation
│   ├── utils/                     # append-only, ledger-validation, logger, money, transaction-fingerprint
│   └── app.js                     # Express app wiring & health endpoints
├── test/                          # Unit tests (money, config, http-security, benchmark-safety)
├── .env.example                   # Safe environment variable template
├── compose.yaml                   # Local Docker Compose stack (Mongo rs0, Redis, API, workers)
├── Dockerfile                     # Multi-stage Node 22 Alpine build
└── server.js                      # API entrypoint
```

---

## Installation and Setup

### Option A: Docker Compose (Recommended)

Requires Docker Desktop with Compose v2.

```bash
git clone <repository-url>
cd backend-ledger-main
cp .env.example .env
docker compose up -d --build
```

This starts `mongo` (single-node replica set `rs0`), `redis`, runs `index-migrations` against `backend_ledger_dev`, and launches `api` (port `3000`), `outbox-dispatcher`, and `notification-worker`.

Verify readiness:
```bash
curl http://localhost:3000/health/components
```

### Option B: Local Node.js Development

Requires **Node.js 22+**, a **MongoDB 7+ Replica Set** (required for ACID transactions), and **Redis 7+** (required for workers).

```bash
npm ci
cp .env.example .env
# Edit .env: set MONGO_URI (replica set) and a 32+ char JWT_SECRET

# Start API
npm run dev

# In separate terminals, start background workers
npm run worker:outbox
npm run worker:notifications
```

---

## Environment Variables

See [`.env.example`](.env.example) for the complete annotated template. Key variables:

| Variable | Required By | Description |
|---|---|---|
| `MONGO_URI` | All processes | MongoDB replica-set connection string (`mongodb://...`) |
| `JWT_SECRET` | API | Signing secret (minimum 32 characters) |
| `PORT` | API | HTTP listen port (default `3000`) |
| `CORS_ORIGINS` | API | Comma-separated exact `http(s)` origins (wildcards rejected) |
| `REDIS_URL` / `REDIS_HOST` | Workers / Health | Redis connection for BullMQ |
| `EMAIL_TRANSPORT` | Notification Worker | `mock` (default), `smtp`, or `gmail-oauth` |
| `OUTBOX_POLL_MS` | Outbox Dispatcher | Polling interval in ms (default `500`) |
| `WORKER_CONCURRENCY` | Notification Worker | BullMQ worker concurrency (default `4`) |
| `DISPOSABLE_DB_NAME` | Migration scripts | Safety guard required when passing `-- --apply` |

---

## API Documentation

Interactive docs are available at `GET /api-docs` (and `GET /api-docs.json`).

### Health & Observability

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/health/live` | Public | Process liveness check |
| `GET` | `/health` / `/health/ready` | Public | MongoDB readiness check (`200` / `503`) |
| `GET` | `/health/components` | Public | MongoDB and Redis connectivity status |

### Authentication (`/api/auth`)

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/auth/register` | Public | Register user, set `HttpOnly` JWT cookie, return token |
| `POST` | `/api/auth/login` | Public | Authenticate user and issue JWT cookie/token |
| `POST` | `/api/auth/logout` | Public | Blacklist current token and clear cookie |

### Accounts (`/api/accounts`)

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/accounts` | Bearer / Cookie JWT | Create a new `ACTIVE` account (`INR` default) |
| `GET` | `/api/accounts` | Bearer / Cookie JWT | List accounts owned by the authenticated user |
| `GET` | `/api/accounts/balance/:accountId` | Owner JWT | Compute derived balance from immutable ledger entries |
| `GET` | `/api/accounts/:accountId/ledger` | Owner JWT | Cursor-paginated ledger history (`?limit=50&before=<id>`) |
| `PUT` | `/api/accounts/:accountId/status` | System User JWT | Transition account status (`ACTIVE`, `FROZEN`, `CLOSED`) |

### Transactions & Admin (`/api/transactions`, `/api/admin`)

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/transactions` | Owner JWT | Execute idempotent double-entry transfer (`{ fromAccount, toAccount, amount, idempotencyKey }`) |
| `POST` | `/api/transactions/:transactionId/reversal` | Owner JWT | Issue idempotent compensating reversal (`{ idempotencyKey }`) |
| `POST` | `/api/transactions/system/initial-funds` | System User JWT | Seed initial funds from system treasury account |
| `GET` | `/api/admin/reconciliation` | System User JWT | Run read-only ledger & balance invariant report |

---

## Testing

### Unit Tests

Run the unit test suite (requires no external database or Redis):

```bash
npm test
```

Verified locally: **19/19 tests passing** across [`test/money.test.js`](test/money.test.js), [`test/config.test.js`](test/config.test.js), [`test/http-security.test.js`](test/http-security.test.js), and [`test/benchmark-safety.test.js`](test/benchmark-safety.test.js), covering paise precision, environment validation, CORS/CSRF/NoSQL-injection guards, rate limiting, and log redaction.

### Integration & Migration Tests

Integration suites require a running MongoDB replica set (`MONGO_TEST_URI`) and disposable Redis (`REDIS_TEST_URL`):

```bash
npm run test:integration       # Phase 1: auth, accounts, transfers, idempotency
npm run test:phase2            # Phase 2: append-only guards, reversals, reconciliation
npm run test:phase3            # Phase 3: outbox dispatcher, BullMQ workers, delivery leases
npm run test:migration-dry-run # Index migration dry-run safety checks
npm run test:all               # Full regression suite (executed in GitHub Actions CI)
```

*Note: Integration suites were not executed during documentation generation because they require live MongoDB replica-set and Redis containers.*

---

## Performance and Benchmarks

The repository includes an isolated `k6` and MongoDB/BullMQ benchmark harness under [`benchmarks/`](benchmarks/README.md).

### Recorded Local Benchmark Run (`20261222-022332-2789b718`)

- **Environment:** Windows 10 (12 logical cores, AMD Ryzen 7 7445HS, 16 GB RAM), Docker Desktop (MongoDB 7.0 `rs0`, Redis 7 Alpine, Node 22 Alpine, 8 workers), `k6 v2.4.0`.
- **Workload:** 10 VUs, 20s per workload against isolated `backend_ledger_benchmark_*_test` database.

#### 1. Balance Aggregation Query Optimization (`query-measure.js`, 200 samples)

| Run | Ledger Entries | Avg Latency | p95 Latency | Explain Execution | Docs Examined |
|---|---:|---:|---:|---:|---:|
| Before covering index (`5714dab1`) | 943 | 3.93 ms | 5.57 ms | 3 ms | 943 |
| After covering index & optimizations (`2789b718`) | 1,134 | 2.62 ms | 3.43 ms | 1 ms | **0** (index-only) |

#### 2. HTTP API Workloads (`k6`, 10 VUs, 20s)

| Workload | Requests | Throughput | Median | p95 | p99 | Failed |
|---|---:|---:|---:|---:|---:|---:|
| Read (Balance + Ledger Page) | 3,340 | 166.11 req/s | 7.69 ms | 21.04 ms | 33.19 ms | 0% |
| Financial Transfers (`₹100`) | 1,106 | 53.98 tx/s | 32.76 ms | 236.78 ms | 1,007.54 ms | 0% |
| Idempotency (Transfer + Replay) | 1,932 | 95.26 req/s | 18.71 ms | 152.73 ms | 919.56 ms | 0% |
| Transfer + Reversal | 800 | 38.97 req/s | 49.11 ms | 843.60 ms | 3,696.66 ms | 0% |

#### 3. Post-Run Correctness & Queue Verification

- **Ledger & Reconciliation:** 4,020 transactions (3,620 transfers, 400 reversals), 8,040 ledger entries, `0` duplicate idempotency groups, `0` customer negative balances, and `reconciliation.clean = true` across all 11 invariant checks.
- **Outbox & BullMQ Drain (`queue-measure.js`):** 4,005/4,005 events delivered (`completed: 4005`, `failed: 0`, `retriedDeliveries: 0`), `43.01` notifications/s, outbox-to-sent latency **p50 = 51 ms**, **p95 = 142 ms**, **p99 = 155 ms**.

---

## Engineering Decisions

- **Derived Balances via Covering Index:** Balances are computed from immutable ledger entries rather than stored as a mutable `balance` field, eliminating balance drift. Adding `ledger_account_balance_cover` (`{ account: 1, type: 1, amountPaise: 1, amount: 1 }`) allows MongoDB to compute balances with `totalDocsExamined: 0`.
- **Deterministic `_id` Lock Ordering:** Transfers increment `transferVersion` on both accounts in sorted `_id` order inside a MongoDB transaction, preventing circular deadlocks when two users transfer to each other concurrently.
- **At-Least-Once Outbox with Idempotent Delivery Leases:** Because Redis cannot join a MongoDB transaction, financial controllers write `outboxEvents` atomically with ledger entries. `outbox-dispatcher` and `notification-worker` handle crashes and Redis outages via expiring leases, BullMQ `jobId` deduplication, and `notificationDeliveries` unique locks.
- **Integer Paise (`amountPaise`) Migration Path:** New transactions store exact integer paise while remaining backward-compatible with legacy rupee-only ledger entries, refusing transfers on unrepresentable balances instead of rounding.

---

## Future Improvements

- Enforce database-level `ledgerAppendOnly` MongoDB roles (`find`, `insert`, `listIndexes` only on `ledgers` and `auditevents`) in production deployments as documented in [`docs/PHASE2-LEDGER-SECURITY.md`](docs/PHASE2-LEDGER-SECURITY.md).
- Add Prometheus/OpenTelemetry metrics export for API latency histograms, outbox lag, and BullMQ queue depth.
- Add periodic ledger balance snapshots/checkpoints for accounts with very high historical entry counts.
