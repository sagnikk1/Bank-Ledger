const fs = require("node:fs")
const path = require("node:path")
const assert = require("node:assert/strict")
const { connectBenchmarkDatabase, assertRunId } = require("./safe-database")

async function main() {
    const runId = assertRunId(process.env.BENCHMARK_RUN_ID)
    const stateFile = path.join(__dirname, "results", `state-${runId}.json`)
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"))
    if (state.runId !== runId) throw new Error("Benchmark state run ID does not match")
    await connectBenchmarkDatabase()
    const Transaction = require("../src/models/transaction.model")
    const Ledger = require("../src/models/ledger.model")
    const Account = require("../src/models/account.model")
    const Outbox = require("../src/models/outboxEvent.model")
    const { reconcileLedger } = require("../src/services/reconciliation.service")

    const prefix = `benchmark:${runId}:`
    const transactions = await Transaction.find({ idempotencyKey: { $regex: `^${prefix}` } }).lean()
    const txIds = transactions.map(transaction => transaction._id)
    const ledgerEntries = txIds.length ? await Ledger.find({ transaction: { $in: txIds } }).lean() : []
    const outboxEvents = txIds.length ? await Outbox.find({ transaction: { $in: txIds } }).lean() : []
    const errors = []
    const byTransaction = new Map()
    for (const entry of ledgerEntries) {
        const id = String(entry.transaction)
        if (!byTransaction.has(id)) byTransaction.set(id, [])
        byTransaction.get(id).push(entry)
    }
    const transactionIds = new Set(transactions.map(transaction => String(transaction._id)))
    const idempotencyPairs = new Set()
    let transferCount = 0
    let reversalCount = 0
    for (const transaction of transactions) {
        const id = String(transaction._id)
        const pair = `${transaction.idempotencyUser}:${transaction.idempotencyKey}`
        if (idempotencyPairs.has(pair)) errors.push(`duplicate scoped idempotency key: ${transaction.idempotencyKey}`)
        idempotencyPairs.add(pair)
        if (transaction.status !== "COMPLETED") errors.push(`benchmark transaction ${id} has status ${transaction.status}`)
        const entries = byTransaction.get(id) || []
        const amountPaise = Number.isSafeInteger(transaction.amountPaise) ? transaction.amountPaise : Math.round(transaction.amount * 100)
        const debit = entries.filter(entry => entry.type === "DEBIT")
        const credit = entries.filter(entry => entry.type === "CREDIT")
        if (entries.length !== 2 || debit.length !== 1 || credit.length !== 1 ||
            debit[0]?.amountPaise !== amountPaise || credit[0]?.amountPaise !== amountPaise) {
            errors.push(`transaction ${id} does not have exactly balanced paise debit and credit entries`)
        }

        if (transaction.kind === "REVERSAL") {
            reversalCount++
            const original = await Transaction.findById(transaction.reversalOf).lean()
            if (!original || original.status !== "COMPLETED" ||
                String(transaction.fromAccount) !== String(original.toAccount) ||
                String(transaction.toAccount) !== String(original.fromAccount) ||
                amountPaise !== (Number.isSafeInteger(original.amountPaise) ? original.amountPaise : Math.round(original.amount * 100))) {
                errors.push(`reversal ${id} does not correctly compensate its original transaction`)
            }
        } else transferCount++

        const expectedEventType = transaction.kind === "REVERSAL" ? "TRANSACTION_REVERSED" : "TRANSFER_COMPLETED"
        const matchingEvents = outboxEvents.filter(event => String(event.transaction) === id && event.eventType === expectedEventType)
        if (matchingEvents.length !== 1) errors.push(`transaction ${id} has ${matchingEvents.length} matching ${expectedEventType} outbox events`)
    }

    for (const entry of ledgerEntries) {
        if (!transactionIds.has(String(entry.transaction))) errors.push(`ledger entry ${entry._id} references an unexpected transaction`)
    }

    const customerIds = state.accounts.customer.map(id => require("mongoose").Types.ObjectId.createFromHexString(id))
    const balanceRows = await Ledger.aggregate([
        { $match: { account: { $in: customerIds } } },
        { $group: { _id: "$account", balancePaise: { $sum: {
            $multiply: [
                { $cond: [ { $ifNull: ["$amountPaise", false] }, "$amountPaise", { $multiply: ["$amount", 100] } ] },
                { $cond: [ { $eq: ["$type", "DEBIT"] }, -1, 1 ] }
            ]
        } } } }
    ])
    const balanceById = new Map(balanceRows.map(row => [String(row._id), row.balancePaise]))
    const customerBalances = state.accounts.customer.map(id => ({ accountId: id, balancePaise: Math.round(balanceById.get(id) || 0) }))
    for (const balance of customerBalances) if (!Number.isSafeInteger(balance.balancePaise) || balance.balancePaise < 0) errors.push(`customer account ${balance.accountId} has a negative or unsafe balance`)
    const capitalAccount = await Account.findById(state.accounts.capital).lean()
    if (!capitalAccount?.allowNegativeBalance) errors.push("benchmark funding counter-account is not explicitly configured to allow its expected contra-balance")

    const duplicateGroups = await Transaction.aggregate([
        { $match: { idempotencyKey: { $regex: `^${prefix}` } } },
        { $group: { _id: { user: "$idempotencyUser", key: "$idempotencyKey" }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } }
    ])
    if (duplicateGroups.length) errors.push(`${duplicateGroups.length} duplicate financial idempotency group(s) found`)

    const reconciliation = await reconcileLedger()
    if (!reconciliation.clean) errors.push("full benchmark database reconciliation found invariant violations")
    const result = {
        runId,
        database: require("mongoose").connection.db.databaseName,
        verifiedAt: new Date().toISOString(),
        transactionCount: transactions.length,
        successfulTransfers: transferCount,
        successfulReversals: reversalCount,
        ledgerEntryCount: ledgerEntries.length,
        outboxEventCount: outboxEvents.length,
        duplicateIdempotencyGroups: duplicateGroups.length,
        customerNegativeBalanceCount: customerBalances.filter(balance => balance.balancePaise < 0).length,
        capitalCounterBalancePaise: Math.round(await Account.findById(state.accounts.capital).then(account => account.getBalancePaise())),
        customerBalances,
        reconciliation: { clean: reconciliation.clean, summary: reconciliation.summary },
        errors,
        passed: errors.length === 0
    }
    const outputPath = path.join(__dirname, "results", `verification-${runId}.json`)
    const label = (process.env.BENCHMARK_LABEL || "run").replace(/[^a-zA-Z0-9_-]/g, "_")
    const namedOutputPath = path.join(__dirname, "results", `verification-${runId}-${label}.json`)
    fs.writeFileSync(outputPath, JSON.stringify(result, null, 2), { flag: "w", mode: 0o600 })
    fs.writeFileSync(namedOutputPath, JSON.stringify(result, null, 2), { flag: "w", mode: 0o600 })
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    if (errors.length) process.exitCode = 1
}

main().catch(error => {
    console.error(`Benchmark verification failed: ${error.message}`)
    process.exitCode = 1
}).finally(async () => {
    await require("mongoose").disconnect().catch(() => {})
})
