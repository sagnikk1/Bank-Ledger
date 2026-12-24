const mongoose = require("mongoose")
const ledgerModel = require("./ledger.model")

const accountSchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "user",
        required: [ true, "Account must be associated with a user" ],
        index: true
    },
    status: {
        type: String,
        enum: {
            values: [ "ACTIVE", "FROZEN", "CLOSED" ],
            message: "Status can be either ACTIVE, FROZEN or CLOSED",
        },
        default: "ACTIVE"
    },
    currency: {
        type: String,
        required: [ true, "Currency is required for creating an account" ],
        default: "INR"
    },
    // A transactional write to this field serializes transfers from the same account.
    transferVersion: {
        type: Number,
        default: 0,
        select: false
    },
    // Reserved for provisioned treasury/clearing accounts; ordinary accounts stay non-negative.
    allowNegativeBalance: {
        type: Boolean,
        default: false,
        immutable: true
    }
}, {
    timestamps: true
})

accountSchema.index({ user: 1, status: 1 })

accountSchema.statics.getBalanceForAccount = async function (accountId, session) {
    const aggregation = ledgerModel.aggregate([
        { $match: { account: accountId } },
        { $group: {
            _id: null,
            totalDebit: { $sum: { $cond: [ { $eq: [ "$type", "DEBIT" ] }, "$amount", 0 ] } },
            totalCredit: { $sum: { $cond: [ { $eq: [ "$type", "CREDIT" ] }, "$amount", 0 ] } }
        } },
        { $project: { _id: 0, balance: { $subtract: [ "$totalCredit", "$totalDebit" ] } } }
    ])
    if (session) aggregation.session(session)
    const [result] = await aggregation
    return result ? result.balance : 0
}

accountSchema.statics.getBalancePaiseForAccount = async function (accountId, session) {
    const aggregation = ledgerModel.aggregate([
        { $match: { account: accountId } },
        { $group: { _id: null, totalPaise: { $sum: {
            $multiply: [
                { $cond: [ { $ifNull: [ "$amountPaise", false ] }, "$amountPaise", { $multiply: [ "$amount", 100 ] } ] },
                { $cond: [ { $eq: [ "$type", "DEBIT" ] }, -1, 1 ] }
            ]
        } } } }
    ])
    if (session) aggregation.session(session)
    const [result] = await aggregation
    if (!result) return 0
    const roundedPaise = Math.round(result.totalPaise)
    if (!Number.isSafeInteger(roundedPaise) || Math.abs(result.totalPaise - roundedPaise) > 1e-7) {
        const error = new Error("Existing ledger balance cannot be represented exactly in paise")
        error.code = "UNREPRESENTABLE_BALANCE"
        throw error
    }
    return roundedPaise
}

accountSchema.methods.getBalance = async function (session) {
    return this.constructor.getBalanceForAccount(this._id, session)
}

accountSchema.methods.getBalancePaise = async function (session) {
    return this.constructor.getBalancePaiseForAccount(this._id, session)
}


const accountModel = mongoose.model("account", accountSchema)



module.exports = accountModel
