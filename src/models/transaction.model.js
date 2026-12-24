const mongoose = require("mongoose")


const transactionSchema = new mongoose.Schema({
    fromAccount: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "account",
        required: [ true, "Transaction must be associated with a from account" ],
        index: true
    },
    toAccount: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "account",
        required: [ true, "Transaction must be associated with a to account" ],
        index: true
    },
    status: {
        type: String,
        enum: {
            values: [ "PENDING", "COMPLETED", "FAILED", "REVERSED" ],
            message: "Status can be either PENDING, COMPLETED, FAILED or REVERSED",
        },
        default: "PENDING"
    },
    kind: {
        type: String,
        enum: [ "TRANSFER", "REVERSAL" ],
        default: "TRANSFER",
        immutable: true
    },
    reversalOf: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "transaction",
        immutable: true
    },
    amount: {
        type: Number,
        required: [ true, "Amount is required for creating a transaction" ],
        min: [ 0.01, "Transaction amount must be positive" ],
        validate: {
            validator: value => Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 100)) && Math.abs(value * 100 - Math.round(value * 100)) < 1e-7,
            message: "Transaction amount must be finite and representable to paise precision"
        }
    },
    // Exact integer paise for newly created records; `amount` remains in rupees
    // for compatibility with the historical schema and API.
    amountPaise: {
        type: Number,
        min: 1,
        validate: {
            validator: function (value) {
                if (value === undefined) return true
                const rupeePaise = this.amount * 100
                return Number.isSafeInteger(value) && Number.isFinite(rupeePaise) &&
                    Math.round(rupeePaise) === value && Math.abs(rupeePaise - value) < 1e-7
            },
            message: "Amount paise must be a safe integer matching the rupee amount"
        }
    },
    idempotencyKey: {
        type: String,
        required: [ true, "Idempotency Key is required for creating a transaction" ],
        trim: true,
        maxlength: 200
    },
    idempotencyUser: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "user",
        required: true,
        immutable: true
    },
    requestFingerprint: {
        type: String,
        required: true,
        immutable: true
    }
}, {
    timestamps: true,
    // Index changes are applied explicitly by scripts/migrate-idempotency.js.
    autoIndex: false
})

transactionSchema.index({ idempotencyUser: 1, idempotencyKey: 1 }, { unique: true })
transactionSchema.index(
    { reversalOf: 1 },
    { unique: true, partialFilterExpression: { reversalOf: { $type: "objectId" } }, name: "transaction_reversal_of_unique" }
)

const transactionModel = mongoose.model("transaction", transactionSchema)


module.exports = transactionModel   
