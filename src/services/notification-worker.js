const mongoose = require("mongoose")
const { Worker } = require("bullmq")
const { createRedisConnection } = require("../config/redis")
const { QUEUE_NAMES, closeRedisConnection } = require("../queues/financial-notifications")
const outboxEventModel = require("../models/outboxEvent.model")
const notificationDeliveryModel = require("../models/notificationDelivery.model")
const transactionModel = require("../models/transaction.model")
const accountModel = require("../models/account.model")
const userModel = require("../models/user.model")
const emailService = require("./email.service")
const logger = require("../utils/logger")

const DELIVERY_LEASE_MS = 300000

function log(level, fields) { (level === "log" ? logger.info : logger[level])(`notification_${fields.outcome || "event"}`, { service: "financial-notification-worker", ...fields }) }

async function claimDelivery(eventId, now = new Date()) {
    const leaseToken = require("crypto").randomUUID()
    try {
        const delivery = await notificationDeliveryModel.findOneAndUpdate({ event: eventId, $or: [
            { status: "RETRYABLE" }, { status: "PROCESSING", leaseUntil: { $lte: now } }
        ] }, {
            $set: { status: "PROCESSING", leaseToken, leaseUntil: new Date(now.getTime() + DELIVERY_LEASE_MS), lastError: null },
            $setOnInsert: { event: eventId },
            $inc: { attempts: 1 }
        }, { upsert: true, returnDocument: "after" })
        if (delivery.status === "SENT") return null
        return delivery
    } catch (error) {
        if (error.code !== 11000) throw error
        const existing = await notificationDeliveryModel.findOne({ event: eventId })
        if (existing?.status === "SENT") return null
        if (existing?.status === "PROCESSING" && existing.leaseUntil > now) {
            const busy = new Error("Notification delivery is leased by another worker")
            busy.code = "DELIVERY_BUSY"
            throw busy
        }
        throw error
    }
}

async function deliverEvent(event) {
    if (event.eventType === "TRANSFER_COMPLETED" || event.eventType === "TRANSACTION_REVERSED") {
        const transaction = await transactionModel.findById(event.transaction).lean()
        if (!transaction || transaction.status !== "COMPLETED") throw new Error("Completed transaction for notification was not found")
        const user = await userModel.findById(transaction.idempotencyUser).lean()
        if (!user) throw new Error("Notification recipient was not found")
        const amount = Number.isSafeInteger(transaction.amountPaise) ? transaction.amountPaise / 100 : transaction.amount
        const destination = await accountModel.findById(transaction.toAccount).lean()
        if (!destination) throw new Error("Notification destination account was not found")
        if (event.eventType === "TRANSACTION_REVERSED") {
            await emailService.sendReversalEmail(user.email, user.name, amount, String(destination._id))
        } else {
            await emailService.sendTransactionEmail(user.email, user.name, amount, String(destination._id))
        }
        return
    }
    if (event.eventType === "ACCOUNT_STATUS_CHANGED") {
        const account = await accountModel.findById(event.account).lean()
        const user = account && await userModel.findById(account.user).lean()
        if (!user) throw new Error("Account status notification recipient was not found")
        await emailService.sendAccountStatusEmail(user.email, user.name, String(account._id), event.payload.toStatus)
        return
    }
    throw new Error(`Unsupported notification event: ${event.eventType}`)
}

async function processNotificationJob(job) {
    const eventId = job.data?.eventId
    if (!mongoose.isObjectIdOrHexString(eventId)) throw new Error("Job has invalid outbox event id")
    const event = await outboxEventModel.findById(eventId).lean()
    if (!event) throw new Error(`Outbox event ${eventId} was not found`)
    if (event.payload?.notificationDisabled) {
        log("log", { outcome: "notification_not_required", eventId, jobId: job.id })
        return { skipped: true }
    }
    const delivery = await claimDelivery(event._id)
    if (!delivery) {
        log("log", { outcome: "already_sent", eventId, jobId: job.id })
        return { duplicate: true }
    }
    try {
        const heartbeat = setInterval(() => {
            notificationDeliveryModel.updateOne({ _id: delivery._id, leaseToken: delivery.leaseToken }, {
                $set: { leaseUntil: new Date(Date.now() + DELIVERY_LEASE_MS) }
            }).catch(error => log("error", { outcome: "delivery_lease_renewal_failed", eventId, error: error.message }))
        }, Math.floor(DELIVERY_LEASE_MS / 3))
        heartbeat.unref?.()
        try { await deliverEvent(event) }
        finally { clearInterval(heartbeat) }
        const sentUpdate = await notificationDeliveryModel.updateOne({ _id: delivery._id, leaseToken: delivery.leaseToken }, {
            $set: { status: "SENT", sentAt: new Date(), leaseUntil: null, leaseToken: null, lastError: null }
        })
        if (sentUpdate.modifiedCount !== 1) throw new Error("Notification delivery lease was lost before completion was recorded")
        log("log", { outcome: "sent", eventId, jobId: job.id, eventType: event.eventType })
        return { sent: true }
    } catch (error) {
        await notificationDeliveryModel.updateOne({ _id: delivery._id, leaseToken: delivery.leaseToken }, {
            $set: { status: "RETRYABLE", leaseUntil: null, leaseToken: null, lastError: String(error.message).slice(0, 1000) }
        }).catch(() => {})
        log("error", { outcome: "delivery_failed", eventId, jobId: job.id, eventType: event.eventType, error: error.message })
        throw error
    }
}

function createNotificationWorkers({ connection = createRedisConnection(), concurrency = Number(process.env.WORKER_CONCURRENCY) || 4 } = {}) {
    const workers = Object.values(QUEUE_NAMES).map(queueName => new Worker(queueName, processNotificationJob, {
        connection,
        concurrency,
        lockDuration: Number(process.env.JOB_LOCK_MS) || 30000
    }))
    for (const worker of workers) {
        worker.on("completed", job => log("log", { outcome: "job_completed", jobId: job.id }))
        worker.on("failed", (job, error) => log("error", { outcome: "job_failed", jobId: job?.id, error: error.message }))
        worker.on("error", error => log("error", { outcome: "worker_error", error: error.message }))
    }
    return { workers, connection }
}

async function closeNotificationWorkers({ workers, connection }) {
    await Promise.all(workers.map(worker => worker.close()))
    await closeRedisConnection(connection)
}

module.exports = { claimDelivery, deliverEvent, processNotificationJob, createNotificationWorkers, closeNotificationWorkers }
