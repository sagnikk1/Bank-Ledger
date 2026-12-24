const crypto = require("crypto")
const outboxEventModel = require("../models/outboxEvent.model")

async function appendOutboxEvent(event, session) {
    if (!session) throw new Error("Outbox events must be inserted within the business MongoDB transaction")
    const [created] = await outboxEventModel.create([event], { session })
    return created
}

const DEFAULT_LEASE_MS = 30000

async function claimNextOutboxEvent({ now = new Date(), leaseMs = DEFAULT_LEASE_MS } = {}) {
    const leaseToken = crypto.randomUUID()
    const event = await outboxEventModel.findOneAndUpdate({
        $or: [
            { status: "PENDING", availableAt: { $lte: now } },
            { status: "PROCESSING", leaseUntil: { $lte: now } }
        ]
    }, {
        $set: { status: "PROCESSING", leaseToken, leaseUntil: new Date(now.getTime() + leaseMs) },
        $inc: { attempts: 1 }
    }, { sort: { createdAt: 1 }, returnDocument: "after" })
    return event
}

async function markOutboxPublished(eventId, leaseToken, now = new Date()) {
    const result = await outboxEventModel.updateOne({ _id: eventId, status: "PROCESSING", leaseToken }, {
        $set: { status: "PUBLISHED", publishedAt: now, leaseUntil: null, leaseToken: null, lastError: null }
    })
    return result.modifiedCount === 1
}

async function releaseOutboxEvent(eventId, leaseToken, error, attempts = 1, now = new Date()) {
    const delay = Math.min(60000, 500 * (2 ** Math.max(0, attempts - 1)))
    await outboxEventModel.updateOne({ _id: eventId, status: "PROCESSING", leaseToken }, {
        $set: {
            status: "PENDING",
            availableAt: new Date(now.getTime() + delay),
            leaseUntil: null,
            leaseToken: null,
            lastError: String(error?.message || error).slice(0, 1000)
        }
    })
}

async function claimOutboxBatch({ now = new Date(), leaseMs = DEFAULT_LEASE_MS, batchSize = 25 } = {}) {
    const candidates = await outboxEventModel.find({
        $or: [
            { status: "PENDING", availableAt: { $lte: now } },
            { status: "PROCESSING", leaseUntil: { $lte: now } }
        ]
    }).sort({ createdAt: 1 }).limit(batchSize).select("_id").lean()
    if (!candidates.length) return []
    const leaseToken = crypto.randomUUID()
    const ids = candidates.map(doc => doc._id)
    await outboxEventModel.updateMany({
        _id: { $in: ids },
        $or: [
            { status: "PENDING", availableAt: { $lte: now } },
            { status: "PROCESSING", leaseUntil: { $lte: now } }
        ]
    }, {
        $set: { status: "PROCESSING", leaseToken, leaseUntil: new Date(now.getTime() + leaseMs) },
        $inc: { attempts: 1 }
    })
    return outboxEventModel.find({ leaseToken, status: "PROCESSING" }).sort({ createdAt: 1 }).lean()
}

async function markOutboxBatchPublished(eventIds, leaseToken, now = new Date()) {
    if (!eventIds.length) return 0
    const result = await outboxEventModel.updateMany(
        { _id: { $in: eventIds }, status: "PROCESSING", leaseToken },
        { $set: { status: "PUBLISHED", publishedAt: now, leaseUntil: null, leaseToken: null, lastError: null } }
    )
    return result.modifiedCount
}

module.exports = { appendOutboxEvent, claimNextOutboxEvent, markOutboxPublished, releaseOutboxEvent, claimOutboxBatch, markOutboxBatchPublished }
