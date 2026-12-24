# Phase 4 production engineering

## HTTP security

- Helmet sets the standard browser security headers. Swagger's inline UI assets are allowed by the configured CSP; API responses remain JSON.
- CORS accepts only exact origins from `CORS_ORIGINS`, with credentials enabled and no wildcard. Requests without an Origin remain usable by non-browser clients.
- Cookie sessions are HttpOnly, use configurable SameSite, are Secure in production, and require an allowed Origin for cookie-authenticated mutations. Bearer clients do not use the cookie CSRF check.
- JSON bodies are limited by `BODY_LIMIT`. Nested `$`/dot query operators and prototype-sensitive keys are rejected before reaching controllers.
- Global and authentication rate limits use the Express process memory store. Limits are per process; multi-replica deployments should add a shared store before relying on aggregate limits.
- Errors use a central JSON handler with request IDs. Internal failures return a generic message. Structured logs omit request bodies, cookies, authorization headers, passwords, emails, and error stacks; known credential strings are redacted.

## Observability and health

- Every request receives a validated or generated `X-Request-ID`, returned to clients, logged with the route template, status, and duration, and reused in audit events.
- API logs are JSON. Outbox and worker logs include stable event/job IDs, outcomes, and sanitized errors.
- `GET /health/live` is process liveness; `/health` and `/health/ready` report MongoDB readiness. `/health/components` also probes configured Redis without making Redis part of the financial API readiness condition.
- Redis errors are visible in dispatcher/worker logs. SMTP failures are retried by BullMQ and reported without affecting committed transactions.

## Query/index review

The existing indexes match current query patterns: account `{user,status}` supports account listing/system-account lookup; ledger `{account,_id}` supports balance aggregation and descending keyset history; ledger `{transaction,account,type}` supports transaction-to-ledger lookup and uniqueness; transaction scoped idempotency and reversal unique indexes support their lookups; outbox status/available-time indexes support dispatch; audit and delivery indexes support event history and deduplication. Ledger history already uses a bounded limit and ObjectId cursor. There is no transaction-history API query to justify additional account/date compound indexes, so none were added speculatively. Reconciliation intentionally scans ledger data and should be scheduled as an administrative operation for large databases.

## API documentation

OpenAPI 3.0 JSON is served at `/api-docs.json`; Swagger UI is at `/api-docs`. The spec tracks the routes under `/api/auth`, `/api/accounts`, `/api/transactions`, `/api/admin`, and the health endpoints, including bearer/cookie authentication and request/error schemas.

## Configuration and CI

`.env.example` documents API, CORS, cookie, rate-limit, Redis, email, worker, test, and migration variables. `.env` and nested `.env` files are ignored by Git and excluded from Docker build context. Do not commit credentials.

GitHub Actions installs from `package-lock.json`, starts the Compose MongoDB replica-set and Redis services as disposable CI infrastructure, runs `npm run test:all` with `MONGO_TEST_URI`/`REDIS_TEST_URL`, and builds the backend image. Integration scripts validate the test database name and write only to generated per-process `*_test_*` database names. They never use `MONGO_URI` as a test target.
