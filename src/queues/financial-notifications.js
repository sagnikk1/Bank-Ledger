const { Queue } = require("bullmq")
const { createRedisConnection } = require("../config/redis")

const QUEUE_NAMES = Object.freeze({
    transactions: "transaction-notifications",
    reversals: "reversal-notifications",
    accounts: "account-events"
})

const JOB_POLICY = Object.freeze({
    attempts: Number(process.env.JOB_ATTEMPTS) || 8,
    backoff: { type: "exponential", delay: Number(process.env.JOB_BACKOFF_MS) || 1000 },
    removeOnComplete: { age: 7 * 24 * 60 * 60, count: 10000 },
    removeOnFail: { age: 30 * 24 * 60 * 60 }
})

function createNotificationQueues(connection = createRedisConnection()) {
    return {
        connection,
        queues: Object.fromEntries(Object.entries(QUEUE_NAMES).map(([key, name]) => [key, new Queue(name, { connection, defaultJobOptions: JOB_POLICY })]))
    }
}

function queueForEvent(queues, eventType) {
    if (eventType === "TRANSFER_COMPLETED") return queues.transactions
    if (eventType === "TRANSACTION_REVERSED") return queues.reversals
    if (eventType === "ACCOUNT_STATUS_CHANGED") return queues.accounts
    throw new Error(`Unsupported outbox event type: ${eventType}`)
}

async function closeNotificationQueues({ connection, queues }) {
    await Promise.all(Object.values(queues).map(queue => queue.close()))
    await closeRedisConnection(connection)
}

async function closeRedisConnection(connection, timeoutMs = 5000) {
    let timeout
    const quit = await Promise.race([
        connection.quit().then(() => true),
        new Promise(resolve => { timeout = setTimeout(() => resolve(false), timeoutMs) })
    ]).finally(() => clearTimeout(timeout))
    if (!quit) connection.disconnect()
}

module.exports = { QUEUE_NAMES, JOB_POLICY, createNotificationQueues, queueForEvent, closeNotificationQueues, closeRedisConnection }
