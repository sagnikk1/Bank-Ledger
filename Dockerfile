# Build production dependencies separately so build-time tooling never enters the runtime image.
FROM node:22-alpine AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts/migrate-idempotency.js scripts/migrate-phase2-indexes.js scripts/migrate-phase3-outbox-indexes.js scripts/reconcile-ledger.js scripts/outbox-dispatcher.js scripts/notification-worker.js ./scripts/
COPY --chown=node:node benchmarks ./benchmarks

USER node
EXPOSE 3000
CMD ["node", "server.js"]
