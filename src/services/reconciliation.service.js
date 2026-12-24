const accountModel = require("../models/account.model")
const ledgerModel = require("../models/ledger.model")
const transactionModel = require("../models/transaction.model")
const { amountPaiseFromRecord, hasBalancedTransferEntries } = require("../utils/ledger-validation")

function paiseExpression() {
    return {
        $cond: [
            { $ifNull: [ "$amountPaise", false ] },
            "$amountPaise",
            { $multiply: [ "$amount", 100 ] }
        ]
    }
}

async function reconcileLedger() {
    const report = {
        generatedAt: new Date().toISOString(),
        readOnly: true,
        scanned: { transactions: 0, ledgerEntries: 0, accounts: 0 },
        missingLedgerEntries: [],
        unbalancedTransactions: [],
        nonCompletedTransactionsWithLedger: [],
        duplicateLedgerEntries: [],
        invalidTransactionReferences: [],
        invalidAccountReferences: [],
        invalidReversalReferences: [],
        duplicateReversals: [],
        accountBalances: [],
        negativeBalances: [],
        negativeBalanceViolations: [],
        unrepresentableBalances: [],
        balanceProjections: { configured: false, discrepancies: [] }
    }

    const transactions = await transactionModel.find({})
        .select("_id fromAccount toAccount amount amountPaise status kind reversalOf")
        .lean()
    const transactionById = new Map(transactions.map(transaction => [String(transaction._id), transaction]))
    report.scanned.transactions = transactions.length

    const groups = await ledgerModel.aggregate([
        { $group: {
            _id: "$transaction",
            count: { $sum: 1 },
            entries: { $push: { _id: "$_id", account: "$account", type: "$type", amount: "$amount", amountPaise: "$amountPaise" } }
        } }
    ])
    const entriesByTransaction = new Map(groups.map(group => [String(group._id), group.entries]))
    report.scanned.ledgerEntries = groups.reduce((count, group) => count + group.count, 0)

    const accounts = await accountModel.collection.find({}, { projection: { _id: 1, user: 1, status: 1, currency: 1, allowNegativeBalance: 1 } }).toArray()
    const existingAccounts = new Set(accounts.map(account => String(account._id)))
    report.scanned.accounts = accounts.length

    for (const transaction of transactions) {
        const id = String(transaction._id)
        const entries = entriesByTransaction.get(id) || []
        for (const [side, accountId] of [["fromAccount", transaction.fromAccount], ["toAccount", transaction.toAccount]]) {
            if (!accountId || !existingAccounts.has(String(accountId))) {
                report.invalidAccountReferences.push({ transactionId: id, side, accountId: accountId ? String(accountId) : null })
            }
        }
        if (transaction.status === "COMPLETED") {
            if (!entries.length) {
                report.missingLedgerEntries.push({ transactionId: id, fromAccount: String(transaction.fromAccount), toAccount: String(transaction.toAccount) })
            } else if (!hasBalancedTransferEntries(transaction, entries)) {
                report.unbalancedTransactions.push({
                    transactionId: id,
                    fromAccount: String(transaction.fromAccount),
                    toAccount: String(transaction.toAccount),
                    amountPaise: amountPaiseFromRecord(transaction),
                    ledgerEntryCount: entries.length,
                    entries: entries.map(entry => ({ ledgerEntryId: String(entry._id), accountId: String(entry.account), type: entry.type, amountPaise: amountPaiseFromRecord(entry) }))
                })
            }
        } else if (entries.length) {
            report.nonCompletedTransactionsWithLedger.push({ transactionId: id, status: transaction.status, ledgerEntryIds: entries.map(entry => String(entry._id)) })
        }

        if (transaction.reversalOf && !transactionById.has(String(transaction.reversalOf))) {
            report.invalidReversalReferences.push({ transactionId: id, reversalOf: String(transaction.reversalOf) })
        }
    }

    for (const [transactionId, entries] of entriesByTransaction) {
        if (!transactionById.has(transactionId)) {
            report.invalidTransactionReferences.push({ transactionId, ledgerEntryIds: entries.map(entry => String(entry._id)) })
        }
        for (const entry of entries) {
            if (!existingAccounts.has(String(entry.account))) {
                report.invalidAccountReferences.push({
                    ledgerEntryId: String(entry._id),
                    transactionId,
                    accountId: String(entry.account)
                })
            }
        }
    }

    report.duplicateLedgerEntries = await ledgerModel.aggregate([
        { $group: {
            _id: { transaction: "$transaction", account: "$account", type: "$type" },
            count: { $sum: 1 },
            entryIds: { $push: "$_id" }
        } },
        { $match: { count: { $gt: 1 } } },
        { $project: {
            _id: 0,
            transactionId: { $toString: "$_id.transaction" },
            accountId: { $toString: "$_id.account" },
            type: "$_id.type",
            count: 1,
            entryIds: { $map: { input: "$entryIds", as: "entryId", in: { $toString: "$$entryId" } } }
        } }
    ])

    report.duplicateReversals = await transactionModel.aggregate([
        { $match: { reversalOf: { $type: "objectId" } } },
        { $group: { _id: "$reversalOf", count: { $sum: 1 }, reversalIds: { $push: "$_id" } } },
        { $match: { count: { $gt: 1 } } },
        { $project: {
            _id: 0,
            originalTransactionId: { $toString: "$_id" },
            count: 1,
            reversalIds: { $map: { input: "$reversalIds", as: "reversalId", in: { $toString: "$$reversalId" } } }
        } }
    ])

    const accountBalances = await ledgerModel.aggregate([
        { $group: {
            _id: "$account",
            balancePaise: { $sum: {
                $multiply: [
                    paiseExpression(),
                    { $cond: [ { $eq: [ "$type", "DEBIT" ] }, -1, 1 ] }
                ]
            } },
            entryCount: { $sum: 1 }
        } }
    ])
    const balanceByAccount = new Map(accountBalances.map(row => [String(row._id), row]))
    for (const account of accounts) {
        const balanceRow = balanceByAccount.get(String(account._id))
        const calculatedPaise = balanceRow ? balanceRow.balancePaise : 0
        const rounded = Math.round(calculatedPaise)
        const representable = Number.isSafeInteger(rounded) && Math.abs(calculatedPaise - rounded) <= 1e-7
        report.accountBalances.push({
            accountId: String(account._id),
            balancePaise: representable ? rounded : null,
            calculatedPaise,
            ledgerEntryCount: balanceRow ? balanceRow.entryCount : 0
        })
        if (!representable) {
            report.unrepresentableBalances.push({ accountId: String(account._id), calculatedPaise })
        } else if (rounded < 0) {
            const negative = { accountId: String(account._id), balancePaise: rounded, allowed: account.allowNegativeBalance === true }
            report.negativeBalances.push(negative)
            if (!negative.allowed) report.negativeBalanceViolations.push(negative)
        }
    }

    const issueArrays = [
        "missingLedgerEntries", "unbalancedTransactions", "nonCompletedTransactionsWithLedger",
        "duplicateLedgerEntries", "invalidTransactionReferences", "invalidAccountReferences",
        "invalidReversalReferences", "duplicateReversals", "negativeBalanceViolations", "unrepresentableBalances"
    ]
    report.summary = Object.fromEntries([
        ...issueArrays.map(key => [key, report[key].length]),
        ["negativeBalances", report.negativeBalances.length]
    ])
    report.clean = issueArrays.every(key => report[key].length === 0)
    return report
}

module.exports = { reconcileLedger }
