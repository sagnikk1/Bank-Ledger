# Phase 3 distributed processing

## Components

- Financial controllers insert `outboxEvents` in the same MongoDB session transaction as the transaction, ledger rows, and success audit events. They never connect to Redis or call an external service.
- `npm run worker:outbox` polls the outbox, atomically claims events with expiring leases, and publishes stable MongoDB event IDs as BullMQ job IDs. It marks an event published only after `queue.add()` succeeds. A publish timeout or Redis outage releases the lease for retry with exponential delay.
- `npm run worker:notifications` consumes three queues: `transaction-notifications`, `reversal-notifications`, and `account-events`. Jobs read committed MongoDB state and use the existing Nodemailer integration.
- `notificationDeliveries` uses a unique event reference and a lease to avoid concurrent delivery. Sent records are retained in MongoDB after BullMQ cleanup.
- Financial reads and transfer authorization remain database/ledger-backed. No balances, ledger history, or transaction reads are cached.

## Delivery guarantees and limits

The outbox and queue use at-least-once publication. Stable job IDs suppress duplicates while a BullMQ job record is retained. The unique delivery record suppresses repeated processing after a confirmed successful send. Redis cannot participate in the MongoDB transaction, so dispatch can publish and crash before marking the outbox row; lease recovery republishes safely.

SMTP/email is not an idempotent operation. If a worker sends an email and crashes before recording `SENT`, a later retry may send it again. A timeout can also leave SMTP acceptance unknown. The worker therefore provides best-effort duplicate suppression, not exactly-once email delivery. Completed financial operations are never rolled back by Redis or email failures.

## Configuration

Copy `.env.example` to `.env` for local development; the API requires `MONGO_URI` and a `JWT_SECRET` of at least 32 characters. The API does not require Redis or email settings. The dispatcher requires MongoDB plus `REDIS_URL` or `REDIS_HOST`; the notification worker also requires an email transport configuration. Missing required values produce a process-specific configuration error.

Redis can use `REDIS_URL` or `REDIS_HOST` and `REDIS_PORT`; optional credentials are `REDIS_USERNAME` and `REDIS_PASSWORD`, and TLS is enabled with `REDIS_TLS=true`. Tuning variables are `REDIS_CONNECT_TIMEOUT_MS`, `OUTBOX_POLL_MS`, `QUEUE_PUBLISH_TIMEOUT_MS`, `JOB_ATTEMPTS`, `JOB_BACKOFF_MS`, `JOB_LOCK_MS`, and `WORKER_CONCURRENCY`.

Choose `EMAIL_TRANSPORT=mock` for local development without external services, `smtp` with `SMTP_HOST`/`SMTP_PORT` (and optional SMTP credentials), or `gmail-oauth` with `EMAIL_USER`, `CLIENT_ID`, `CLIENT_SECRET`, and `REFRESH_TOKEN`. SMTP timeouts are configurable with `EMAIL_CONNECTION_TIMEOUT_MS`, `EMAIL_GREETING_TIMEOUT_MS`, and `EMAIL_SOCKET_TIMEOUT_MS`. Keep real secrets in the deployment secret manager/environment and out of source control.

For integration tests, `REDIS_TEST_URL` must point to a dedicated disposable Redis instance. The tests do not use `REDIS_URL` implicitly.

## Index deployment

`scripts/migrate-phase3-outbox-indexes.js` is read-only by default. `--apply` requires `DISPOSABLE_DB_NAME` to exactly match the connected database name and that name to contain `test`, `dev`, or `disposable`. It was not run against any existing database. Review the dry-run output and arrange the required outbox scan indexes and unique notification delivery event index through the deployment's approved database migration process before starting Phase 3 processes. Existing Phase 1/2 index migrations remain separate.

No cache invalidation is needed because no financial read cache was introduced.

