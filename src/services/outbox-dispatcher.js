const { createNotificationQueues, queueForEvent, closeNotificationQueues } = require("../queues/financial-notifications")
const { claimNextOutboxEvent, markOutboxPublished, releaseOutboxEvent, claimOutboxBatch, markOutboxBatchPublished } = require("./outbox.service")
const logger = require("../utils/logger")

function log(level, fields) { (level === "log" ? logger.info : logger[level])(`outbox_${fields.outcome || "event"}`, { service: "outbox-dispatcher", ...fields }) }

async function dispatchOne(queues, options = {}) {
    const event = await claimNextOutboxEvent(options)
    if (!event) return false
    const eventId = String(event._id)
    try {
        const queue = queueForEvent(queues.queues, event.eventType)
        let timer
        await Promise.race([
            queue.add(event.eventType, { eventId }, { jobId: eventId }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Queue publication timed out")), Number(process.env.QUEUE_PUBLISH_TIMEOUT_MS) || 5000) })
        ]).finally(() => clearTimeout(timer))
        const marked = await markOutboxPublished(event._id, event.leaseToken)
        log("log", { outcome: marked ? "published" : "published_lease_lost", eventId, eventType: event.eventType })
        return true
    } catch (error) {
        await releaseOutboxEvent(event._id, event.leaseToken, error, event.attempts)
        log("error", { outcome: "publish_failed", eventId, eventType: event.eventType, error: error.message })
        return false
    }
}

async function dispatchBatch(queues, options = {}) {
    const batchSize = options.batchSize || Number(process.env.OUTBOX_BATCH_SIZE) || 25
    const events = await claimOutboxBatch({ ...options, batchSize })
    if (!events.length) return 0
    const byQueue = new Map()
    for (const event of events) {
        const queue = queueForEvent(queues.queues, event.eventType)
        if (!byQueue.has(queue)) byQueue.set(queue, [])
        byQueue.get(queue).push(event)
    }
    const publishedIds = []
    const leaseToken = events[0].leaseToken
    const timeoutMs = Number(process.env.QUEUE_PUBLISH_TIMEOUT_MS) || 5000
    for (const [queue, queueEvents] of byQueue.entries()) {
        try {
            let timer
            await Promise.race([
                queue.addBulk(queueEvents.map(event => ({
                    name: event.eventType,
                    data: { eventId: String(event._id) },
                    opts: { jobId: String(event._id) }
                }))),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Queue publication timed out")), timeoutMs) })
            ]).finally(() => clearTimeout(timer))
            for (const event of queueEvents) publishedIds.push(event._id)
        } catch (error) {
            await Promise.all(queueEvents.map(event =>
                releaseOutboxEvent(event._id, event.leaseToken, error, event.attempts)
            ))
            log("error", { outcome: "publish_failed", count: queueEvents.length, error: error.message })
        }
    }
    if (publishedIds.length) {
        const marked = await markOutboxBatchPublished(publishedIds, leaseToken)
        log("log", { outcome: "published_batch", count: publishedIds.length, marked })
    }
    return publishedIds.length
}

async function runDispatcher({ signal, pollMs = Number(process.env.OUTBOX_POLL_MS) || 500, queues = createNotificationQueues() } = {}) {
    try {
        while (!signal?.aborted) {
            const dispatched = await dispatchBatch(queues)
            if (!dispatched) await new Promise(resolve => {
                const timer = setTimeout(resolve, pollMs)
                signal?.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
            })
        }
    } finally {
        await closeNotificationQueues(queues)
    }
}

module.exports = { dispatchOne, dispatchBatch, runDispatcher }
