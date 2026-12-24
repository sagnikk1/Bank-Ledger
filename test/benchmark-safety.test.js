const test = require("node:test")
const assert = require("node:assert/strict")
const { assertBenchmarkTarget, assertRunId } = require("../benchmarks/safe-database")

function withBenchmarkEnv(uri, databaseName, callback) {
    const oldUri = process.env.MONGO_URI
    const oldDatabase = process.env.BENCHMARK_DB_NAME
    try {
        if (uri === undefined) delete process.env.MONGO_URI
        else process.env.MONGO_URI = uri
        if (databaseName === undefined) delete process.env.BENCHMARK_DB_NAME
        else process.env.BENCHMARK_DB_NAME = databaseName
        return callback()
    } finally {
        if (oldUri === undefined) delete process.env.MONGO_URI
        else process.env.MONGO_URI = oldUri
        if (oldDatabase === undefined) delete process.env.BENCHMARK_DB_NAME
        else process.env.BENCHMARK_DB_NAME = oldDatabase
    }
}

test("benchmark database guard requires the exact dedicated Compose test database", () => {
    assert.throws(() => withBenchmarkEnv(undefined, undefined, assertBenchmarkTarget), /MONGO_URI/)
    assert.throws(() => withBenchmarkEnv("mongodb://example.com/backend_ledger_benchmark_test", "backend_ledger_benchmark_test", assertBenchmarkTarget), /dedicated Compose mongo service/)
    assert.throws(() => withBenchmarkEnv("mongodb://localhost/backend_ledger_benchmark_test", "backend_ledger_benchmark_test", assertBenchmarkTarget), /dedicated Compose mongo service/)
    assert.throws(() => withBenchmarkEnv("mongodb://mongo:27017/backend_ledger_dev", "backend_ledger_dev", assertBenchmarkTarget), /run-scoped backend_ledger_benchmark/)
    assert.throws(() => withBenchmarkEnv("mongodb://mongo:27017/backend_ledger_benchmark_test", "backend_ledger_benchmark_test", assertBenchmarkTarget), /run-scoped backend_ledger_benchmark/)
    assert.equal(withBenchmarkEnv(
        "mongodb://mongo:27017/backend_ledger_benchmark_20261221_abcdef12_test?replicaSet=rs0",
        "backend_ledger_benchmark_20261221_abcdef12_test",
        assertBenchmarkTarget
    ), "backend_ledger_benchmark_20261221_abcdef12_test")
    assert.equal(withBenchmarkEnv(
        "mongodb://mongo:27017/backend_ledger_benchmark_manual_test?replicaSet=rs0",
        "backend_ledger_benchmark_manual_test",
        assertBenchmarkTarget
    ), "backend_ledger_benchmark_manual_test")
})

test("benchmark run IDs are filesystem and queue safe", () => {
    assert.equal(assertRunId("20261218-run_1"), "20261218-run_1")
    for (const value of ["", "../prod", "run:bad", "x".repeat(81), undefined]) assert.throws(() => assertRunId(value))
})
