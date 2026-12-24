const mongoose = require("mongoose")
const transactionModel = require("../models/transaction.model")
const ledgerModel = require("../models/ledger.model")
const accountModel = require("../models/account.model")
const { appendOutboxEvent } = require("../services/outbox.service")
const { writeAuditEvent, writeAuditEvents, recordFailedAudit } = require("../services/audit.service")
const { amountInPaise } = require("../utils/money")
const { transactionFingerprint } = require("../utils/transaction-fingerprint")
const { amountPaiseFromRecord, hasBalancedTransferEntries } = require("../utils/ledger-validation")
const logger = require("../utils/logger")

function validObjectId(value) {
    return typeof value === "string" && mongoose.Types.ObjectId.isValid(value) && String(new mongoose.Types.ObjectId(value)) === value.toLowerCase()
}

function canonicalObjectId(value) { return new mongoose.Types.ObjectId(value).toString() }

function duplicateKey(error) { return error && error.code === 11000 }

async function respondExisting(req, res, scope, key, requestFingerprint, failureAction = "TRANSFER_FAILED") {
    const existing = await transactionModel.findOne({ idempotencyUser: scope, idempotencyKey: key }).lean()
    if (!existing) return false
    if (existing.requestFingerprint !== requestFingerprint) {
        await recordFailedAudit(req, { action: failureAction, transaction: existing._id, metadata: { reasonCode: "IDEMPOTENCY_CONFLICT" } })
        res.status(409).json({ message: "Idempotency key was already used with a different request" })
    } else if (existing.status === "PENDING") {
        res.status(202).json({ message: "Transaction is still processing", transaction: existing })
    } else if (existing.status === "COMPLETED") {
        res.status(200).json({ message: "Transaction already processed", transaction: existing })
    } else {
        res.status(409).json({ message: `Transaction is ${existing.status.toLowerCase()}`, transaction: existing })
    }
    return true
}

async function performTransfer({ req, res, fromAccountId, toAccountId, amountPaise, key, system = false }) {
    if (!validObjectId(fromAccountId) || !validObjectId(toAccountId)) {
        await recordFailedAudit(req, { action: "TRANSFER_FAILED", metadata: { reasonCode: "INVALID_ACCOUNT_ID", amountPaise } })
        return res.status(400).json({ message: "Invalid account id" })
    }
    fromAccountId = canonicalObjectId(fromAccountId)
    toAccountId = canonicalObjectId(toAccountId)
    if (fromAccountId === toAccountId) {
        await recordFailedAudit(req, { action: "TRANSFER_FAILED", fromAccount: fromAccountId, toAccount: toAccountId, metadata: { reasonCode: "SAME_ACCOUNT", amountPaise } })
        return res.status(400).json({ message: "Source and destination accounts must differ" })
    }

    const amount = amountPaise / 100
    const scope = req.user._id
    const requestFingerprint = transactionFingerprint(fromAccountId, toAccountId, amountPaise)
    if (await respondExisting(req, res, scope, key, requestFingerprint)) return

    const [fromAccount, toAccount] = await Promise.all([
        accountModel.findById(fromAccountId).select("user status currency").lean(),
        accountModel.findById(toAccountId).select("status currency").lean()
    ])
    if (!fromAccount || !toAccount) {
        await recordFailedAudit(req, { action: "TRANSFER_FAILED", fromAccount: fromAccount?._id || (validObjectId(fromAccountId) ? fromAccountId : null), toAccount: toAccount?._id || (validObjectId(toAccountId) ? toAccountId : null), metadata: { reasonCode: "ACCOUNT_NOT_FOUND", amountPaise } })
        return res.status(404).json({ message: "Source or destination account not found" })
    }
    if (String(fromAccount.user) !== String(req.user._id)) {
        await recordFailedAudit(req, { action: "TRANSFER_FAILED", fromAccount: fromAccount._id, toAccount: toAccount._id, metadata: { reasonCode: "NOT_OWNER", amountPaise } })
        return res.status(403).json({ message: "You do not own the source account" })
    }
    if (fromAccount.status !== "ACTIVE" || toAccount.status !== "ACTIVE") {
        await recordFailedAudit(req, { action: "TRANSFER_FAILED", fromAccount: fromAccount._id, toAccount: toAccount._id, metadata: { reasonCode: "ACCOUNT_INACTIVE", amountPaise } })
        return res.status(400).json({ message: "Both accounts must be ACTIVE" })
    }
    if (fromAccount.currency !== toAccount.currency) {
        await recordFailedAudit(req, { action: "TRANSFER_FAILED", fromAccount: fromAccount._id, toAccount: toAccount._id, metadata: { reasonCode: "CURRENCY_MISMATCH", amountPaise } })
        return res.status(400).json({ message: "Account currencies must match" })
    }

    const session = await mongoose.startSession()
    let persisted
    try {
        await session.withTransaction(async () => {
            // MongoDB sessions do not support parallel operations within a transaction.
            // Lock both endpoints in deterministic _id order while reading their current state,
            // serializing outgoing spends and conflicting with concurrent freeze/close changes.
            const lockOrder = [fromAccount._id, toAccount._id].sort((a, b) => String(a).localeCompare(String(b)))
            const lockedById = new Map()
            for (const targetId of lockOrder) {
                const locked = await accountModel.findOneAndUpdate(
                    { _id: targetId, status: "ACTIVE" },
                    { $inc: { transferVersion: 1 } },
                    { session, returnDocument: "after" }
                ).select("user status currency").lean()
                if (!locked) {
                    const exists = await accountModel.findById(targetId).session(session).select("_id").lean()
                    if (!exists) throw Object.assign(new Error("Source or destination account not found"), { httpStatus: 404 })
                    throw Object.assign(new Error("Both accounts must be ACTIVE"), { httpStatus: 400 })
                }
                lockedById.set(String(targetId), locked)
            }
            const currentFromAccount = lockedById.get(String(fromAccount._id))
            const currentToAccount = lockedById.get(String(toAccount._id))
            if (String(currentFromAccount.user) !== String(scope)) throw Object.assign(new Error("You do not own the source account"), { httpStatus: 403 })
            if (currentFromAccount.currency !== currentToAccount.currency) throw Object.assign(new Error("Account currencies must match"), { httpStatus: 400 })

            let balancePaise
            try {
                balancePaise = await accountModel.getBalancePaiseForAccount(fromAccount._id, session)
            } catch (error) {
                if (error.code === "UNREPRESENTABLE_BALANCE") error.httpStatus = 409
                throw error
            }
            if (!Number.isSafeInteger(balancePaise) || balancePaise < amountPaise) {
                throw Object.assign(new Error("Insufficient balance"), { httpStatus: 400, balance: balancePaise / 100 })
            }

            const [transaction] = await transactionModel.create([{
                fromAccount: fromAccount._id,
                toAccount: toAccount._id,
                amount,
                amountPaise,
                idempotencyUser: scope,
                idempotencyKey: key,
                requestFingerprint,
                status: "PENDING"
            }], { session })
            await ledgerModel.create([
                { account: fromAccount._id, amount, amountPaise, transaction: transaction._id, type: "DEBIT" },
                { account: toAccount._id, amount, amountPaise, transaction: transaction._id, type: "CREDIT" }
            ], { session, ordered: true })
            persisted = await transactionModel.findOneAndUpdate(
                { _id: transaction._id }, { $set: { status: "COMPLETED" } }, { returnDocument: "after", session }
            )
            const auditFields = {
                transaction: transaction._id,
                fromAccount: fromAccount._id,
                toAccount: toAccount._id,
                metadata: { amountPaise, currency: currentFromAccount.currency }
            }
            await writeAuditEvents(req, [
                { ...auditFields, action: "TRANSFER_CREATED", outcome: "SUCCESS" },
                { ...auditFields, action: "TRANSFER_COMPLETED", outcome: "SUCCESS" }
            ], session)
            await appendOutboxEvent({
                eventType: "TRANSFER_COMPLETED",
                transaction: transaction._id,
                actor: scope,
                payload: { notificationDisabled: system }
            }, session)
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } })
    } catch (error) {
        if (duplicateKey(error) && await respondExisting(req, res, scope, key, requestFingerprint)) return
        await recordFailedAudit(req, {
            action: "TRANSFER_FAILED",
            fromAccount: fromAccount._id,
            toAccount: toAccount._id,
            metadata: { reasonCode: error.code === "UNREPRESENTABLE_BALANCE" ? "UNREPRESENTABLE_BALANCE" : error.message === "Insufficient balance" ? "INSUFFICIENT_FUNDS" : "TRANSACTION_ABORTED", amountPaise }
        })
        if (error.httpStatus) return res.status(error.httpStatus).json({
            message: error.message,
            ...(error.balance !== undefined ? { balance: error.balance, requested: amount } : {})
        })
        logger.error("transfer_transaction_failed", { requestId: req.id, error })
        return res.status(503).json({ message: "Transfer could not be completed; retry with the same idempotency key" })
    } finally {
        await session.endSession()
    }

    return res.status(201).json({ message: "Transaction completed successfully", transaction: persisted })
}

async function createTransaction(req, res) {
    const { fromAccount, toAccount, amount, idempotencyKey } = req.body || {}
    const amountPaise = amountInPaise(amount)
    if (!fromAccount || !toAccount || !idempotencyKey || amountPaise === null) {
        return res.status(400).json({ message: "Valid fromAccount, toAccount, positive amount (up to 2 decimals), and idempotencyKey are required" })
    }
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200) {
        return res.status(400).json({ message: "Idempotency key must be a non-empty string of at most 200 characters" })
    }
    return performTransfer({ req, res, fromAccountId: fromAccount, toAccountId: toAccount, amountPaise, key: idempotencyKey.trim() })
}

async function createInitialFundsTransaction(req, res) {
    const { toAccount, amount, idempotencyKey } = req.body || {}
    const amountPaise = amountInPaise(amount)
    if (!toAccount || !idempotencyKey || amountPaise === null) {
        return res.status(400).json({ message: "Valid toAccount, positive amount (up to 2 decimals), and idempotencyKey are required" })
    }
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200) {
        return res.status(400).json({ message: "Idempotency key must be a non-empty string of at most 200 characters" })
    }
    const systemAccount = await accountModel.findOne({ user: req.user._id, status: "ACTIVE" })
    if (!systemAccount) return res.status(404).json({ message: "Active system user account not found" })
    return performTransfer({ req, res, fromAccountId: String(systemAccount._id), toAccountId: toAccount, amountPaise, key: idempotencyKey.trim(), system: true })
}

async function reverseTransaction(req, res) {
    const { transactionId } = req.params
    const { idempotencyKey } = req.body || {}
    const fail = async (status, message, reasonCode, extra = {}) => {
        await recordFailedAudit(req, {
            action: "REVERSAL_FAILED",
            relatedTransaction: validObjectId(transactionId) ? transactionId : null,
            metadata: { reasonCode, ...extra }
        })
        return res.status(status).json({ message })
    }

    if (!validObjectId(transactionId)) return fail(400, "Invalid transaction id", "INVALID_TRANSACTION_ID")
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200) {
        return fail(400, "A non-empty idempotencyKey of at most 200 characters is required", "INVALID_IDEMPOTENCY_KEY")
    }

    const original = await transactionModel.findById(canonicalObjectId(transactionId)).lean()
    if (!original) return fail(404, "Transaction not found", "TRANSACTION_NOT_FOUND")
    const originalFromAccount = await accountModel.findById(original.fromAccount).select("user status currency").lean()
    if (!originalFromAccount) return fail(409, "Original transaction references a missing source account", "ACCOUNT_REFERENCE_INVALID")
    if (String(originalFromAccount.user) !== String(req.user._id)) return fail(403, "You are not authorized to reverse this transaction", "NOT_OWNER")
    const amountPaise = amountPaiseFromRecord(original)
    if (original.status !== "COMPLETED" || original.kind === "REVERSAL" || original.reversalOf || amountPaise === null) {
        return fail(409, "Only completed, non-reversal transactions with valid amounts can be reversed", "TRANSACTION_NOT_REVERSIBLE")
    }

    const key = idempotencyKey.trim()
    const fromAccountId = canonicalObjectId(original.toAccount)
    const toAccountId = canonicalObjectId(original.fromAccount)
    const scope = req.user._id
    const requestFingerprint = transactionFingerprint(fromAccountId, toAccountId, amountPaise, { reversalOf: original._id })
    if (await respondExisting(req, res, scope, key, requestFingerprint, "REVERSAL_FAILED")) return

    const alreadyReversed = await transactionModel.findOne({ reversalOf: original._id }).select("_id").lean()
    if (alreadyReversed) return fail(409, "Transaction has already been reversed", "ALREADY_REVERSED")

    const originalToAccount = await accountModel.findById(original.toAccount).select("status currency").lean()
    if (!originalFromAccount || !originalToAccount) return fail(409, "Original transaction references a missing account", "ACCOUNT_REFERENCE_INVALID")
    if (originalFromAccount.status !== "ACTIVE" || originalToAccount.status !== "ACTIVE") {
        return fail(409, "Both accounts must be ACTIVE to reverse this transaction", "ACCOUNT_INACTIVE")
    }
    if (originalFromAccount.currency !== originalToAccount.currency) return fail(409, "Original transaction accounts have incompatible currencies", "CURRENCY_MISMATCH")

    const session = await mongoose.startSession()
    let persisted
    try {
        await session.withTransaction(async () => {
            const currentOriginal = await transactionModel.findById(original._id).session(session)
            if (!currentOriginal || currentOriginal.status !== "COMPLETED" || currentOriginal.kind === "REVERSAL" || currentOriginal.reversalOf) {
                throw Object.assign(new Error("Original transaction is no longer reversible"), { httpStatus: 409, code: "NOT_REVERSIBLE" })
            }
            if (await transactionModel.findOne({ reversalOf: currentOriginal._id }).session(session)) {
                throw Object.assign(new Error("Transaction has already been reversed"), { httpStatus: 409, code: "REVERSAL_EXISTS" })
            }

            // Keep operations on this session sequential; parallel commands can invalidate
            // the active transaction number on the MongoDB server.
            const originalEntries = await ledgerModel.find({ transaction: currentOriginal._id }).session(session).lean()
            if (!hasBalancedTransferEntries(currentOriginal, originalEntries)) {
                throw Object.assign(new Error("Original transaction ledger entries are missing or unbalanced"), { httpStatus: 409, code: "ORIGINAL_LEDGER_INVALID" })
            }

            const lockOrder = [currentOriginal.fromAccount, currentOriginal.toAccount].sort((a, b) => String(a).localeCompare(String(b)))
            const lockedById = new Map()
            for (const targetId of lockOrder) {
                const locked = await accountModel.findOneAndUpdate(
                    { _id: targetId, status: "ACTIVE" },
                    { $inc: { transferVersion: 1 } },
                    { session, returnDocument: "after" }
                ).select("user status currency").lean()
                if (!locked) {
                    const exists = await accountModel.findById(targetId).session(session).select("_id").lean()
                    if (!exists) throw Object.assign(new Error("Original transaction references a missing account"), { httpStatus: 409, code: "ACCOUNT_REFERENCE_INVALID" })
                    throw Object.assign(new Error("Both accounts must be ACTIVE to reverse this transaction"), { httpStatus: 409, code: "ACCOUNT_INACTIVE" })
                }
                lockedById.set(String(targetId), locked)
            }
            const currentFromAccount = lockedById.get(String(currentOriginal.fromAccount))
            const currentToAccount = lockedById.get(String(currentOriginal.toAccount))
            if (String(currentFromAccount.user) !== String(scope)) throw Object.assign(new Error("You are not authorized to reverse this transaction"), { httpStatus: 403, code: "NOT_OWNER" })
            if (currentFromAccount.currency !== currentToAccount.currency) throw Object.assign(new Error("Original transaction accounts have incompatible currencies"), { httpStatus: 409, code: "CURRENCY_MISMATCH" })

            let availablePaise
            try {
                availablePaise = await accountModel.getBalancePaiseForAccount(currentToAccount._id, session)
            } catch (error) {
                if (error.code === "UNREPRESENTABLE_BALANCE") error.httpStatus = 409
                throw error
            }
            if (availablePaise < amountPaise) {
                throw Object.assign(new Error("Destination account has insufficient funds to reverse this transaction"), { httpStatus: 409, code: "INSUFFICIENT_REVERSAL_FUNDS" })
            }

            const amount = amountPaise / 100
            const [reversal] = await transactionModel.create([{
                fromAccount: currentOriginal.toAccount,
                toAccount: currentOriginal.fromAccount,
                amount,
                amountPaise,
                idempotencyUser: scope,
                idempotencyKey: key,
                requestFingerprint,
                kind: "REVERSAL",
                reversalOf: currentOriginal._id,
                status: "PENDING"
            }], { session })
            await ledgerModel.create([
                { account: currentOriginal.toAccount, amount, amountPaise, transaction: reversal._id, type: "DEBIT" },
                { account: currentOriginal.fromAccount, amount, amountPaise, transaction: reversal._id, type: "CREDIT" }
            ], { session, ordered: true })
            persisted = await transactionModel.findOneAndUpdate(
                { _id: reversal._id }, { $set: { status: "COMPLETED" } }, { returnDocument: "after", session }
            )
            const auditFields = {
                transaction: reversal._id,
                relatedTransaction: currentOriginal._id,
                fromAccount: currentOriginal.toAccount,
                toAccount: currentOriginal.fromAccount,
                metadata: { amountPaise, currency: currentFromAccount.currency }
            }
            await writeAuditEvents(req, [
                { ...auditFields, action: "REVERSAL_CREATED", outcome: "SUCCESS" },
                { ...auditFields, action: "REVERSAL_COMPLETED", outcome: "SUCCESS" }
            ], session)
            await appendOutboxEvent({
                eventType: "TRANSACTION_REVERSED",
                transaction: reversal._id,
                relatedTransaction: currentOriginal._id,
                actor: scope,
                payload: {}
            }, session)
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } })
    } catch (error) {
        if (await respondExisting(req, res, scope, key, requestFingerprint, "REVERSAL_FAILED")) return
        await recordFailedAudit(req, {
            action: "REVERSAL_FAILED",
            relatedTransaction: original._id,
            metadata: { reasonCode: error.code || "REVERSAL_ABORTED", amountPaise }
        })
        if (error.httpStatus) return res.status(error.httpStatus).json({ message: error.message })
        if (duplicateKey(error)) {
            return res.status(409).json({ message: "Transaction has already been reversed or the idempotency key is already in use" })
        }
        logger.error("reversal_transaction_failed", { requestId: req.id, error })
        return res.status(503).json({ message: "Reversal could not be completed; retry with the same idempotency key" })
    } finally {
        await session.endSession()
    }

    return res.status(201).json({ message: "Transaction reversed successfully", transaction: persisted })
}

module.exports = { createTransaction, createInitialFundsTransaction, reverseTransaction }
