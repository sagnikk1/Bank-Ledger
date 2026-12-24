const fs = require("node:fs")
const path = require("node:path")
const mongoose = require("mongoose")
const { assertRunId, connectBenchmarkDatabase } = require("./safe-database")

function percentile(values, p) {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]
}

function cursorStats(value) {
    if (!value || typeof value !== "object") return null
    if (value.executionStats) return value.executionStats
    for (const nested of Object.values(value)) {
        if (Array.isArray(nested)) {
            for (const item of nested) {
                const found = cursorStats(item)
                if (found) return found
            }
        } else {
            const found = cursorStats(nested)
            if (found) return found
        }
    }
    return null
}

async function main() {
    const runId = assertRunId(process.env.BENCHMARK_RUN_ID)
    const label = String(process.env.BENCHMARK_LABEL || "run").replace(/[^a-zA-Z0-9_-]/g, "_")
    const statePath = path.join(__dirname, "results", `state-${runId}.json`)
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"))
    await connectBenchmarkDatabase()
    const accountId = new mongoose.Types.ObjectId(state.accounts.hotSource)
    const ledger = mongoose.connection.db.collection("ledgers")
    const pipeline = [
        { $match: { account: accountId } },
        { $group: { _id: null, totalPaise: { $sum: {
            $multiply: [
                { $cond: [ { $ifNull: [ "$amountPaise", false ] }, "$amountPaise", { $multiply: [ "$amount", 100 ] } ] },
                { $cond: [ { $eq: [ "$type", "DEBIT" ] }, -1, 1 ] }
            ]
        } } } }
    ]
    const ledgerEntriesForAccount = await ledger.countDocuments({ account: accountId })
    for (let i = 0; i < 20; i++) await ledger.aggregate(pipeline).toArray()
    const samplesMs = []
    for (let i = 0; i < 200; i++) {
        const start = process.hrtime.bigint()
        await ledger.aggregate(pipeline).toArray()
        samplesMs.push(Number(process.hrtime.bigint() - start) / 1e6)
    }
    const explain = await ledger.aggregate(pipeline).explain("executionStats")
    const execution = cursorStats(explain)
    const result = {
        runId,
        label,
        database: mongoose.connection.db.databaseName,
        query: "account.getBalancePaise aggregation against the shared hot source account",
        ledgerEntriesForAccount,
        samples: samplesMs.length,
        latencyMs: {
            avg: samplesMs.reduce((sum, value) => sum + value, 0) / samplesMs.length,
            p50: percentile(samplesMs, 0.50),
            p95: percentile(samplesMs, 0.95),
            p99: percentile(samplesMs, 0.99)
        },
        explain: execution ? {
            executionTimeMillis: execution.executionTimeMillis,
            totalDocsExamined: execution.totalDocsExamined,
            totalKeysExamined: execution.totalKeysExamined,
            nReturned: execution.nReturned
        } : { unavailable: true }
    }
    const output = path.join(__dirname, "results", `query-${runId}-${label}.json`)
    fs.writeFileSync(output, JSON.stringify(result, null, 2), { flag: "wx", mode: 0o600 })
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
}

main().catch(error => {
    console.error(`Balance query measurement failed: ${error.message}`)
    process.exitCode = 1
}).finally(async () => {
    await mongoose.disconnect().catch(() => {})
})
