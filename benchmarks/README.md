# Isolated k6 benchmark suite

This suite measures the existing HTTP API and, when its dedicated Redis service is healthy, the MongoDB outbox/BullMQ notification path. It does not load production data or use production credentials.

## API and authorization map

Routes are from `src/app.js`, route modules, and their middleware:

| Workload | Request | Authorization |
|---|---|---|
| Account balance | `GET /api/accounts/balance/:accountId` | Bearer JWT; account must belong to user |
| Ledger first/next page | `GET /api/accounts/:accountId/ledger?limit=25[&before=<ObjectId>]` | Bearer JWT; account must belong to user; page size is bounded to 100 |
| Transfer | `POST /api/transactions` with `{fromAccount,toAccount,amount,idempotencyKey}` | Bearer JWT; source account owner |
| Reversal | `POST /api/transactions/:transactionId/reversal` with `{idempotencyKey}` | Bearer JWT; original source account owner |

The suite seeds a synthetic user's bearer token in the isolated test database so authentication setup is not included in timed API measurements. There is no transaction-history GET route in this backend. The suite benchmarks ledger history pagination and does not invent or call a missing transaction endpoint. Reversal workload creates and reverses its own completed transfer.

## Requirements

- Docker Desktop with Docker Compose v2.
- k6 available on the host `PATH` (scripts run on the host against the locally published API).
- PowerShell 7 or Windows PowerShell 5.1.

MongoDB 7 replica set, Redis 7, API, outbox dispatcher and notification worker run in their own Compose project with project-specific persistent volumes. No host MongoDB or Redis service is required. The runner refuses to start if Docker or k6 is missing.

## Run

From the repository root in PowerShell:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
./benchmarks/run-benchmarks.ps1
```

Default controlled workload runs at 1, 5 and 10 virtual users, each for 20 seconds per workload. Read workloads run a 10-second one-VU warmup, then account-balance and ledger pagination reads. Financial workloads separately exercise successful ₹100 transfers, same-key replay, same-source concurrent transfers and transfer-plus-reversal. Each financial run is followed by database verification.

For a longer run at selected controlled levels (up to 100 VUs and 600 seconds per workload):

```powershell
./benchmarks/run-benchmarks.ps1 -LoadLevels 1,5,10,20 -DurationSeconds 60
```

Each runner invocation uses a unique `backend_ledger_benchmark_<run-id>_test` database in the isolated benchmark MongoDB replica set and a run-specific Redis volume. The seeder/verifier accept only the Compose service hostname `mongo`, a run-scoped benchmark database name, and an exact match between `MONGO_URI` and `BENCHMARK_DB_NAME`. They reject localhost, external hosts, SRV URLs, credentials and other database names. Migrations run only in this isolated benchmark Compose project against that run's database. It does not use a `.env` file or change the main development Compose project or volume. Generated synthetic users, JWTs and state files are kept under ignored `benchmarks/results`.

The seeder creates unique users/accounts and balanced opening ledger transactions. Its designated capital counter-account is explicitly allowed a negative balance to represent initial funding in a double-entry ledger. Correctness verification requires every customer account to remain nonnegative, requires all transactions to have balanced debit/credit entries, checks reversal links and compensation amounts, checks idempotency uniqueness and outbox correspondence, and requires clean read-only reconciliation. The expected capital contra-balance is reported separately.

## Output and interpretation

Each run creates `benchmarks/results/<run-id>/` with k6 JSON-lines raw samples, per-workload summary JSON, run/hardware/software metadata, Docker container CPU/memory snapshots, and queue drain/retry summaries when Redis workers are available. Queue summaries include their measurement label in the filename so recovery retries preserve earlier evidence. A separate ignored state JSON holds the synthetic user's bearer token and account IDs so those values are not embedded in k6 output.

k6 summaries report request rate and average, median, p90, p95 and p99 response time. `http_req_failed` and custom checks expose errors; financial verification JSON reports record counts and reconciliation status. Queue reports include outbox-to-sent latency percentiles, end-to-end notifications per second, drain duration/backlog recovery state, BullMQ state counts, delivery attempts, and retried deliveries.

This is a benchmark run, not an optimization comparison. Save raw output and metadata; compare runs only when software, host/container resources, data volume, VU levels, duration and workload are held constant. The transaction-history API workload is omitted because the route does not exist. MongoDB query execution time is not inferred from HTTP latency.

## Retry/backlog test and teardown

When Redis is healthy, the runner submits a unique disposable BullMQ job twice under one job ID, deliberately fails its first processor attempt, confirms the exponential retry succeeds once, and removes only that uniquely named probe queue. Notification backlog measurement waits for this run's published outbox events to reach SENT. If Redis/worker startup fails, HTTP and financial workloads still run and queue measurements are recorded as skipped.

Stop benchmark services without deleting their data:

```powershell
docker compose --project-name backend-ledger-phase5a-benchmark --file benchmarks/compose.yaml down
```

Benchmark volumes are dedicated and separate from development Compose volumes. They are retained by `down`; remove them only when you explicitly intend to discard benchmark data.
