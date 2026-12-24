const accountModel = require("../models/account.model");
const mongoose = require("mongoose")
const ledgerModel = require("../models/ledger.model")
const { writeAuditEvent } = require("../services/audit.service")
const { appendOutboxEvent } = require("../services/outbox.service")


async function createAccountController(req, res) {
    const session = await mongoose.startSession()
    let account
    try {
        await session.withTransaction(async () => {
            ;[account] = await accountModel.create([{ user: req.user._id }], { session })
            await writeAuditEvent(req, {
                action: "ACCOUNT_CREATED",
                outcome: "SUCCESS",
                account: account._id,
                metadata: { currency: account.currency }
            }, session)
        })
        return res.status(201).json({ account })
    } finally {
        await session.endSession()
    }

}

async function getUserAccountsController(req, res) {

    const accounts = await accountModel.find({ user: req.user._id });

    res.status(200).json({
        accounts
    })
}

async function getAccountBalanceController(req, res) {
    const { accountId } = req.params;

    if (!mongoose.isObjectIdOrHexString(accountId)) {
        return res.status(400).json({ message: "Invalid account id" })
    }

    const account = await accountModel.findOne({
        _id: accountId,
        user: req.user._id
    }).select("_id").lean()

    if (!account) {
        return res.status(404).json({
            message: "Account not found"
        })
    }

    const balance = await accountModel.getBalanceForAccount(account._id);

    res.status(200).json({
        accountId: account._id,
        balance: balance
    })
}

async function getAccountLedgerController(req, res) {
    const { accountId } = req.params
    if (!mongoose.isObjectIdOrHexString(accountId)) return res.status(400).json({ message: "Invalid account id" })
    const account = await accountModel.findOne({ _id: accountId, user: req.user._id }).select("_id").lean()
    if (!account) return res.status(404).json({ message: "Account not found" })

    const rawLimit = Number(req.query.limit || 50)
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
        return res.status(400).json({ message: "limit must be an integer from 1 to 100" })
    }
    const query = { account: account._id }
    if (req.query.before) {
        if (!mongoose.isObjectIdOrHexString(req.query.before)) return res.status(400).json({ message: "Invalid before cursor" })
        query._id = { $lt: new mongoose.Types.ObjectId(req.query.before) }
    }
    const rows = await ledgerModel.find(query)
        .sort({ _id: -1 })
        .limit(rawLimit + 1)
        .populate("transaction", "status kind amount amountPaise reversalOf createdAt")
        .lean()
    const hasMore = rows.length > rawLimit
    const entries = hasMore ? rows.slice(0, rawLimit) : rows
    return res.status(200).json({
        accountId: account._id,
        entries,
        nextCursor: hasMore ? String(entries[entries.length - 1]._id) : null
    })
}

async function updateAccountStatusController(req, res) {
    const { accountId } = req.params
    const { status } = req.body || {}
    if (!mongoose.isObjectIdOrHexString(accountId)) return res.status(400).json({ message: "Invalid account id" })
    if (![ "ACTIVE", "FROZEN", "CLOSED" ].includes(status)) return res.status(400).json({ message: "Invalid account status" })

    const session = await mongoose.startSession()
    let changedAccount
    try {
        await session.withTransaction(async () => {
            const account = await accountModel.findById(accountId).session(session)
            if (!account) throw Object.assign(new Error("Account not found"), { httpStatus: 404 })
            if (account.status === status) {
                changedAccount = account
                return
            }
            const canTransition = account.status !== "CLOSED" &&
                (status === "CLOSED" || (account.status === "ACTIVE" && status === "FROZEN") || (account.status === "FROZEN" && status === "ACTIVE"))
            if (!canTransition) throw Object.assign(new Error("Closed accounts cannot change status"), { httpStatus: 409 })
            const previousStatus = account.status
            await accountModel.updateOne({ _id: account._id, status: previousStatus }, { $set: { status } }, { session })
            changedAccount = await accountModel.findById(account._id).session(session)
            await writeAuditEvent(req, {
                action: "ACCOUNT_STATUS_CHANGED",
                outcome: "SUCCESS",
                account: account._id,
                metadata: { fromStatus: previousStatus, toStatus: status }
            }, session)
            await appendOutboxEvent({
                eventType: "ACCOUNT_STATUS_CHANGED",
                account: account._id,
                actor: req.user._id,
                payload: { fromStatus: previousStatus, toStatus: status }
            }, session)
        })
        return res.status(200).json({ account: changedAccount })
    } catch (error) {
        if (error.httpStatus) return res.status(error.httpStatus).json({ message: error.message })
        throw error
    } finally {
        await session.endSession()
    }
}


module.exports = {
    createAccountController,
    getUserAccountsController,
    getAccountBalanceController,
    getAccountLedgerController,
    updateAccountStatusController
}
