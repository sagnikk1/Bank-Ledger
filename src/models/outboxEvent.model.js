const mongoose = require("mongoose")

const outboxEventSchema = new mongoose.Schema({
    eventType: {
        type: String,
        enum: ["TRANSFER_COMPLETED", "TRANSACTION_REVERSED", "ACCOUNT_STATUS_CHANGED"],
        required: true,
        immutable: true
    },
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: "transaction", default: null, immutable: true },
    relatedTransaction: { type: mongoose.Schema.Types.ObjectId, ref: "transaction", default: null, immutable: true },
    account: { type: mongoose.Schema.Types.ObjectId, ref: "account", default: null, immutable: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null, immutable: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
    status: { type: String, enum: ["PENDING", "PROCESSING", "PUBLISHED"], default: "PENDING", required: true },
    availableAt: { type: Date, default: Date.now, required: true },
    leaseUntil: { type: Date, default: null },
    leaseToken: { type: String, default: null },
    attempts: { type: Number, default: 0, min: 0 },
    publishedAt: { type: Date, default: null },
    lastError: { type: String, default: null, maxlength: 1000 }
}, { timestamps: { createdAt: true, updatedAt: true }, autoIndex: false })

outboxEventSchema.index({ status: 1, availableAt: 1, createdAt: 1 }, { name: "outbox_pending_dispatch" })
outboxEventSchema.index({ status: 1, leaseUntil: 1 }, { name: "outbox_expired_leases" })
outboxEventSchema.index({ eventType: 1, createdAt: -1 }, { name: "outbox_event_history" })
outboxEventSchema.index({ transaction: 1, createdAt: -1 }, { name: "outbox_transaction_history" })
outboxEventSchema.index({ account: 1, createdAt: -1 }, { name: "outbox_account_history" })

module.exports = mongoose.model("outboxEvent", outboxEventSchema)
