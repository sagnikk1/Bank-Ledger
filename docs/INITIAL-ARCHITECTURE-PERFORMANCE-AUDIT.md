# Initial Backend Architecture and Performance Audit

This is the pre-change architecture snapshot for the Phase 5 performance work. No application or benchmark-runner behavior has been changed for this audit. The only evidence already present for the PowerShell runner issue is the existing `benchmarks/results/debug.log`.

## Runtime and request paths

- `server.js` validates API configuration, connects to MongoDB, verifies required indexes, and starts the Express app in `src/app.js`.
- Express mounts `/api/auth`, `/api/accounts`, `/api/transactions`, and `/api/admin`; account, transaction, and admin operations use Bearer JWT or HttpOnly cookie authentication. Auth middleware checks the token blacklist and loads the user for protected requests.
- Global and auth-specific in-process rate limiters, Helmet, exact-origin CORS, cookie CSRF checks, JSON-size limits, NoSQL input rejection, request IDs, and centralized error handling are installed in `src/app.js`.
- Health endpoints expose process liveness, Mongo readiness, and an optional Mongo/Redis component check. Structured request and worker logs exist; Mongo query durations and command plans are not recorded by runtime instrumentation.
- There is no transaction-history GET endpoint. The owner-protected ledger endpoint is `GET /api/accounts/:accountId/ledger`, using bounded `_id` keyset pagination. Owner balance reads use `GET /api/accounts/balance/:accountId`.

## Financial model and consistency

- `Account` has status, currency, a transactional `transferVersion` lock field, and an immutable `allowNegativeBalance` provisioning flag. It stores no authoritative balance projection.
- `Transaction` records rupee amount plus integer paise, sender/receiver, status, idempotency scope/key/fingerprint, and optional reversal relation. Idempotency is uniquely indexed by authenticated user and key; one reversal per original is protected by a partial unique index.
- `Ledger` records immutable debit/credit entries with integer paise for new records. `Account.getBalancePaise()` aggregates ledger entries, with a historical rupee-only fallback. Balance reads are ledger-authoritative.
- Transfer and reversal controllers validate ownership, account status/currency, and amount. Inside MongoDB `withTransaction`, they lock both accounts, aggregate the sending-side ledger balance, create the transaction and balanced ledger rows, mark completion, and insert audit/outbox records. Email and Redis work occur outside those transactions.
- Idempotent replay checks the scoped unique transaction index. Reversal creates compensating entries and links a new transaction to the original; it does not rewrite original ledger history.
- Mongoose hooks protect append-only ledger and audit models. Native-driver access/DB-admin privileges can bypass the hooks; MongoDB roles are the stronger enforcement layer.

## Queries and existing indexes

- Account list/system-account patterns use `{user,status}`. Ledger history and balance match on account, with `{account,_id:-1}` supporting ordered history. `{transaction,account,type}` supports transaction ledger lookup and prevents duplicate side/type entries.
- Transactions have sender/receiver indexes, scoped idempotency uniqueness, and unique partial reversal linkage. Outbox claim/lease and notification delivery indexes support dispatch and deduplication. Models disable automatic index creation where migration control is required; startup verifies critical indexes.
- Account balance aggregates scan the indexed ledger range for that account. Transfer/reversal perform this aggregate in the transaction, so hot accounts and long ledger histories may increase lock/transaction time. This is a correctness-first path and the main suspected write-latency hotspot.
- Authentication performs blacklist and user lookups on protected requests. Reconciliation scans transaction, ledger, and account collections and builds in-memory maps; it is an administrative full-ledger operation, not a request-path query.
- The audit found no transaction-history API query to optimize or benchmark. Query-level execution time is unavailable without `explain`/Mongo profiler or driver command monitoring.

## Distributed notification processing

- Financial controllers append Mongo outbox events in their ACID transaction.
- The dispatcher claims pending/expired events with leases, publishes stable event IDs to BullMQ, then marks them published. Redis is not used as financial authority.
- Three queues route transfer, reversal, and account-status notifications. Workers use a unique Mongo delivery record/lease and retry transient failures. Delivery is at-least-once; SMTP acceptance followed by a worker crash can still duplicate an email.
- There is no cache on account balances or ledger history. Redis is used for BullMQ queues and component health checks.

## Existing validation and infrastructure

- Unit and HTTP-security tests cover money, configuration, auth/security middleware, and log redaction. Replica-set integration scripts cover Phase 1 transfers/concurrency/idempotency, Phase 2 reversal/audit/reconciliation, Phase 3 outbox and worker retries, and migration dry-run safety.
- Docker Compose in `compose.yaml` is the development stack. `benchmarks/compose.yaml` is a separate stack/database (`backend_ledger_benchmark_test`) with its own project volumes, migrations, API, MongoDB replica set, Redis, dispatcher, and notification worker.
- k6 scripts cover balance/ledger reads and transfer/idempotency/contention/reversal calls. Seed/verification scripts enforce a dedicated DB target and check ledger, balances, idempotency, outbox, reversal, and reconciliation invariants. Queue scripts measure outbox-to-SENT delivery and probe BullMQ retry behavior.
- No completed k6 raw samples or saved before/after benchmark result set was found. `benchmarks/results/debug.log` contains an earlier failed launch; it is diagnostic output, not benchmark data.

## Suspected performance and correctness risks to measure

1. **Ledger aggregation per balance/transfer:** execution cost grows with entries for each account; no cached projection is present. Measure endpoint latency and aggregation execution stats at controlled per-account ledger sizes before changing the design.
2. **Account lock contention:** writes to both account `transferVersion` fields serialize hot-account transfers and may increase transaction retries/conflicts. Measure successful throughput, status/error mix, and p95/p99 under both distributed-source and shared-source workloads.
3. **Transaction retry/failure accounting:** the API returns 503 on unknown transaction errors and 400 for insufficient funds; the benchmark must separate expected business rejections from infrastructure failures and verify persisted records afterward.
4. **Read-path authentication work:** each protected request includes blacklist and user reads in addition to endpoint queries; k6 latency is full-request latency, not isolated Mongo query time.
5. **Outbox and email capacity:** dispatcher publishes one claimed event at a time; worker concurrency is configurable. Queue backlog drain and notification completion latency need actual Redis measurements. Email retry probe measures BullMQ semantics, not real SMTP throughput.
6. **Reconciliation cost:** full collection scans and in-memory transaction maps may become memory/latency risks as the ledger grows. Measure separately on isolated synthetic dataset sizes; do not include it in API RPS claims.
7. **Benchmark environment variance:** CPU, RAM, Docker limits, MongoDB cache state, dataset size, queue concurrency, VUs, and warmup must be recorded and held constant for comparisons. No optimization should be made before the first successful baseline run.

## Baseline definition

The baseline will be the unchanged application revision under the isolated benchmark Compose stack after fixing only runner compatibility (PowerShell native output and PS 5.1 basic HTTP parsing). Baseline output must retain k6 raw samples, summaries, workload/config metadata, container resource samples, financial verification, reconciliation, and queue results. Any later application optimization must be measured against the same workload and deployment configuration.
