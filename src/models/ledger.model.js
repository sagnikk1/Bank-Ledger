const mongoose = require('mongoose');
const installAppendOnlyGuards = require("../utils/append-only")


const ledgerSchema = new mongoose.Schema({
    account: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "account",
        required: [ true, "Ledger must be associated with an account" ],
        immutable: true
    },
    amount: {
        type: Number,
        required: [ true, "Amount is required for creating a ledger entry" ],
        min: [ 0.01, "Ledger amount must be positive" ],
        validate: {
            validator: value => Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 100)) && Math.abs(value * 100 - Math.round(value * 100)) < 1e-7,
            message: "Ledger amount must be finite and representable to paise precision"
        },
        immutable: true
    },
    // New entries carry exact integer paise. Older entries remain readable via amount in rupees.
    amountPaise: {
        type: Number,
        min: 1,
        immutable: true,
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
    transaction: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "transaction",
        required: [ true, "Ledger must be associated with a transaction" ],
        immutable: true
    },
    type: {
        type: String,
        enum: {
            values: [ "CREDIT", "DEBIT" ],
            message: "Type can be either CREDIT or DEBIT",
        },
        required: [ true, "Ledger type is required" ],
        immutable: true
    }
}, { timestamps: true, autoIndex: false })

ledgerSchema.index({ account: 1, _id: -1 }, { name: "ledger_account_history" })
// Covers the balance aggregation so MongoDB can sum account rows from index keys
// without fetching full immutable ledger documents. Includes legacy `amount` too.
ledgerSchema.index(
    { account: 1, type: 1, amountPaise: 1, amount: 1 },
    { name: "ledger_account_balance_cover" }
)
ledgerSchema.index(
    { transaction: 1, account: 1, type: 1 },
    { unique: true, name: "ledger_transaction_account_type_unique" }
)

installAppendOnlyGuards(ledgerSchema, "Ledger")


const ledgerModel = mongoose.model('ledger', ledgerSchema);

module.exports = ledgerModel;
