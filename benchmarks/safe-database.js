const mongoose = require("mongoose")

const ALLOWED_HOSTS = new Set(["mongo"])

function assertBenchmarkTarget() {
    const value = process.env.MONGO_URI
    if (!value) throw new Error("Benchmark safety: MONGO_URI must point to the dedicated benchmark compose service")
    const uri = new URL(value)
    const databaseName = decodeURIComponent(uri.pathname.replace(/^\//, ""))
    if (!/^mongodb:\/\//i.test(value) || uri.username || uri.password || !ALLOWED_HOSTS.has(uri.hostname)) {
        throw new Error("Benchmark safety: only unauthenticated mongodb:// connections to the dedicated Compose mongo service are allowed")
    }
    if (!/^backend_ledger_benchmark_[a-zA-Z0-9_-]+_test$/.test(databaseName) || process.env.BENCHMARK_DB_NAME !== databaseName) {
        throw new Error("Benchmark safety: database must have the run-scoped backend_ledger_benchmark_<run-id>_test name and match BENCHMARK_DB_NAME exactly")
    }
    return databaseName
}

async function connectBenchmarkDatabase() {
    const databaseName = assertBenchmarkTarget()
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000, autoIndex: false })
    const hello = await mongoose.connection.db.admin().command({ hello: 1 })
    if (!hello.setName || !hello.isWritablePrimary || mongoose.connection.db.databaseName !== databaseName) {
        await mongoose.disconnect()
        throw new Error("Benchmark safety: target must be a writable primary in a MongoDB replica set")
    }
    return mongoose
}

function assertRunId(value) {
    if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) {
        throw new Error("BENCHMARK_RUN_ID must be 1–80 letters, digits, underscores or hyphens")
    }
    return value
}

module.exports = { assertBenchmarkTarget, connectBenchmarkDatabase, assertRunId }
