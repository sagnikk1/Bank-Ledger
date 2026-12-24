const mongoose = require("mongoose")
const installAppendOnlyGuards = require("../utils/append-only")

const auditEventSchema = new mongoose.Schema({
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null, immutable: true },
    action: {
        type: String,
        enum: [
            "TRANSFER_CREATED", "TRANSFER_COMPLETED", "TRANSFER_FAILED",
            "REVERSAL_CREATED", "REVERSAL_COMPLETED", "REVERSAL_FAILED",
            "ACCOUNT_CREATED", "ACCOUNT_STATUS_CHANGED", "RECONCILIATION_RUN"
        ],
        required: true,
        immutable: true
    },
    outcome: { type: String, enum: [ "SUCCESS", "FAILURE" ], required: true, immutable: true },
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: "transaction", default: null, immutable: true },
    relatedTransaction: { type: mongoose.Schema.Types.ObjectId, ref: "transaction", default: null, immutable: true },
    fromAccount: { type: mongoose.Schema.Types.ObjectId, ref: "account", default: null, immutable: true },
    toAccount: { type: mongoose.Schema.Types.ObjectId, ref: "account", default: null, immutable: true },
    account: { type: mongoose.Schema.Types.ObjectId, ref: "account", default: null, immutable: true },
    requestId: { type: String, trim: true, maxlength: 200, default: null, immutable: true },
    metadata: { type: mongoose.Schema.Types.Mixed, default: () => ({}), immutable: true }
}, { timestamps: { createdAt: true, updatedAt: false }, autoIndex: false })

auditEventSchema.index({ actor: 1, createdAt: -1 }, { name: "audit_actor_history" })
auditEventSchema.index({ transaction: 1, createdAt: -1 }, { name: "audit_transaction_history" })
auditEventSchema.index({ relatedTransaction: 1, createdAt: -1 }, { name: "audit_related_transaction_history" })
auditEventSchema.index({ fromAccount: 1, createdAt: -1 }, { name: "audit_from_account_history" })
auditEventSchema.index({ toAccount: 1, createdAt: -1 }, { name: "audit_to_account_history" })
auditEventSchema.index({ account: 1, createdAt: -1 }, { name: "audit_account_history" })
auditEventSchema.index({ action: 1, createdAt: -1 }, { name: "audit_action_history" })

installAppendOnlyGuards(auditEventSchema, "Audit")

module.exports = mongoose.model("auditEvent", auditEventSchema)
