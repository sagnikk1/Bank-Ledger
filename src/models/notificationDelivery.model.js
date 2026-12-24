const mongoose = require("mongoose")

const notificationDeliverySchema = new mongoose.Schema({
    event: { type: mongoose.Schema.Types.ObjectId, ref: "outboxEvent", required: true, immutable: true },
    status: { type: String, enum: ["PROCESSING", "RETRYABLE", "SENT"], required: true },
    leaseToken: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, default: null },
    lastError: { type: String, default: null, maxlength: 1000 }
}, { timestamps: true, autoIndex: false })

notificationDeliverySchema.index({ event: 1 }, { unique: true, name: "notification_event_once" })
notificationDeliverySchema.index({ status: 1, leaseUntil: 1 }, { name: "notification_expired_leases" })

module.exports = mongoose.model("notificationDelivery", notificationDeliverySchema)
