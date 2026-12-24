const fs = require("node:fs")
const path = require("node:path")
const { assertRunId, connectBenchmarkDatabase } = require("./safe-database")
const { createRedisConnection } = require("../src/config/redis")
const { QUEUE_NAMES } = require("../src/queues/financial-notifications")

function percentile(values, percent) {
    if (!values.length) return null
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.max(0, Math.ceil(percent * sorted.length) - 1)]
}

async function main() {
    const runId = assertRunId(process.env.BENCHMARK_RUN_ID)
    await connectBenchmarkDatabase()
    const mongoose = require("mongoose")
    const Transaction = require("../src/models/transaction.model")
    const Outbox = require("../src/models/outboxEvent.model")
    const Delivery = require("../src/models/notificationDelivery.model")
    const transactions = await Transaction.find({ idempotencyKey: { $regex: `^benchmark:${runId}:http:` } }).select("_id").lean()
    const transactionIds = transactions.map(transaction => transaction._id)
    const events = transactionIds.length
        ? await Outbox.find({ transaction: { $in: transactionIds }, "payload.notificationDisabled": { $ne: true } }).lean()
        : []
    const startedAt = Date.now()
    const startingDeliveries = events.length ? await Delivery.find({ event: { $in: events.map(event => event._id) } }).lean() : []
    const startingDeliveryByEvent = new Map(startingDeliveries.map(delivery => [String(delivery.event), delivery]))
    const outboxPendingAtDrainStart = events.filter(event => event.status !== "PUBLISHED").length
    const notificationPendingAtDrainStart = events.filter(event => startingDeliveryByEvent.get(String(event._id))?.status !== "SENT").length
    const timeoutAt = startedAt + (Number(process.env.BENCHMARK_QUEUE_DRAIN_TIMEOUT_MS) || 120000)
    let deliveries = []
    while (Date.now() < timeoutAt) {
        deliveries = events.length ? await Delivery.find({ event: { $in: events.map(event => event._id) } }).lean() : []
        const deliveryByEvent = new Map(deliveries.map(delivery => [String(delivery.event), delivery]))
        const drained = events.every(event => event.status === "PUBLISHED" && deliveryByEvent.get(String(event._id))?.status === "SENT")
        if (drained) break
        await new Promise(resolve => setTimeout(resolve, 250))
        if (events.length) {
            const fresh = await Outbox.find({ _id: { $in: events.map(event => event._id) } }).lean()
            events.splice(0, events.length, ...fresh)
        }
    }
    deliveries = events.length ? await Delivery.find({ event: { $in: events.map(event => event._id) } }).lean() : []
    const deliveryByEvent = new Map(deliveries.map(delivery => [String(delivery.event), delivery]))
    const drainedEvents = events.filter(event => event.status === "PUBLISHED" && deliveryByEvent.get(String(event._id))?.status === "SENT")
    const latenciesMs = drainedEvents.map(event => Math.max(0, deliveryByEvent.get(String(event._id)).sentAt.getTime() - event.createdAt.getTime()))
    const firstEventAt = events.length ? Math.min(...events.map(event => event.createdAt.getTime())) : null
    const lastSentAt = drainedEvents.length ? Math.max(...drainedEvents.map(event => deliveryByEvent.get(String(event._id)).sentAt.getTime())) : null
    const endToEndWindowSeconds = firstEventAt !== null && lastSentAt !== null ? Math.max(0.001, (lastSentAt - firstEventAt) / 1000) : 0
    const elapsedSeconds = (Date.now() - startedAt) / 1000
    const connection = createRedisConnection({ lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null })
    await connection.connect()
    const queues = Object.values(QUEUE_NAMES).map(name => ({ name, queue: new (require("bullmq").Queue)(name, { connection: connection.duplicate() }) }))
    const queuesByName = new Map(queues.map(item => [item.name, item.queue]))
    const jobStates = { waiting: 0, active: 0, delayed: 0, failed: 0, completed: 0, missing: 0 }
    for (const event of events) {
        const queueName = event.eventType === "TRANSFER_COMPLETED" ? QUEUE_NAMES.transactions
            : event.eventType === "TRANSACTION_REVERSED" ? QUEUE_NAMES.reversals
                : QUEUE_NAMES.accounts
        const job = await queuesByName.get(queueName).getJob(String(event._id))
        if (!job) { jobStates.missing++; continue }
        const state = await job.getState()
        if (Object.hasOwn(jobStates, state)) jobStates[state]++
    }
    const result = {
        runId,
        measuredAt: new Date().toISOString(),
        eventCount: events.length,
        drainedEventCount: drainedEvents.length,
        outboxPendingAtDrainStart,
        notificationPendingAtDrainStart,
        drainDurationSeconds: elapsedSeconds,
        endToEndWindowSeconds,
        notificationsPerSecond: endToEndWindowSeconds > 0 ? Number((drainedEvents.length / endToEndWindowSeconds).toFixed(3)) : 0,
        outboxToSentLatencyMs: {
            p50: percentile(latenciesMs, 0.5),
            p90: percentile(latenciesMs, 0.9),
            p95: percentile(latenciesMs, 0.95),
            p99: percentile(latenciesMs, 0.99)
        },
        deliveryAttempts: deliveries.reduce((sum, delivery) => sum + delivery.attempts, 0),
        retriedDeliveries: deliveries.filter(delivery => delivery.attempts > 1).length,
        bullMqRunJobStates: jobStates,
        passed: drainedEvents.length === events.length
    }
    const label = String(process.env.BENCHMARK_LABEL || "run").replace(/[^a-zA-Z0-9_-]/g, "_")
    const outputFile = path.join(__dirname, "results", `queue-${runId}-${label}.json`)
    fs.writeFileSync(outputFile, JSON.stringify(result, null, 2), { flag: "w", mode: 0o600 })
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    const queueClients = await Promise.all(queues.map(({ queue }) => queue.client))
    await Promise.race([
        Promise.allSettled(queues.map(({ queue }) => queue.close())),
        new Promise(resolve => setTimeout(resolve, 5000))
    ])
    for (const client of queueClients) client?.disconnect?.()
    connection?.disconnect?.()
    if (!result.passed) process.exitCode = 1
}

main().catch(error => {
    console.error(`Queue benchmark failed: ${error.message}`)
    process.exitCode = 1
}).finally(async () => {
    await require("mongoose").disconnect().catch(() => {})
    // This is a one-shot CLI probe; force exit after cleanup if a Redis client
    // leaves an internal keep-alive handle open.
    setTimeout(() => process.exit(process.exitCode || 0), 0)
})
