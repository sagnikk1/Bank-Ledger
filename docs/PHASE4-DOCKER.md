# Phase 4 local Docker environment

From the backend repository root, run:

```sh
docker compose up --build
```

Compose starts a single-node MongoDB replica set, persistent local Redis, the API, the outbox dispatcher, and the notification worker. Services wait for healthy dependencies. The index migration service only targets the Compose-local database named `backend_ledger_dev`, guarded by the migration scripts' exact disposable-name checks. MongoDB and Redis use named development volumes. This environment does not require an external MongoDB URI, Redis URL, or production credentials.

The default email transport is Nodemailer's local mock transport. To use the optional Mailpit SMTP inbox, set `EMAIL_TRANSPORT=smtp` in your local `.env` and start with:

```sh
docker compose --profile smtp up --build
```

Mailpit's inbox UI is available on port 8025 and SMTP on port 1025 by default. `.env` is excluded from the image build context; secrets are passed to containers through runtime environment variables only.

The API health check is available at `http://localhost:3000/health`. MongoDB and Redis publish local ports 27017 and 6379 by default; set `MONGO_PUBLISHED_PORT`, `REDIS_PUBLISHED_PORT`, or `PORT` to avoid local port conflicts.

To stop containers while retaining development data, use `docker compose down`. `docker compose down -v` removes the named development data volumes and should only be used when the local data is disposable.
