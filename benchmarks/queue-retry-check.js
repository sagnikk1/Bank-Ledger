const { Queue, Worker, QueueEvents } = require("bullmq")
const fs = require("node:fs")
const path = require("node:path")
const { createRedisConnection } = require("../src/config/redis")
const { assertRunId } = require("./safe-database")

async function main() {
    const runId = assertRunId(process.env.BENCHMARK_RUN_ID)
    const queueName = `ledger-bench-retry-${runId}`
    const jobId = `retry-probe-${runId}`
    const baseConnection = createRedisConnection({ lazyConnect: true, maxRetriesPerRequest: null, retryStrategy: () => null })
    await baseConnection.connect()
    const queue = new Queue(queueName, {
        connection: baseConnection.duplicate(),
        defaultJobOptions: { attempts: 2, backoff: { type: "exponential", delay: 50 }, removeOnComplete: false, removeOnFail: false }
    })
    const events = new QueueEvents(queueName, { connection: baseConnection.duplicate() })
    let attempts = 0
    const worker = new Worker(queueName, async job => {
        attempts++
        if (job.attemptsMade === 0) throw new Error("intentional benchmark retry probe")
        return { processed: true, runId }
    }, { connection: baseConnection.duplicate(), concurrency: 1, lockDuration: 5000 })
    try {
        await events.waitUntilReady()
        await worker.waitUntilReady()
        const startedAt = Date.now()
        const original = await queue.add("retry-probe", { runId }, { jobId })
        await queue.add("retry-probe", { runId, duplicate: true }, { jobId })
        const result = await original.waitUntilFinished(events, 15000)
        const job = await queue.getJob(jobId)
        const output = {
            runId,
            queue: queueName,
            duplicateAdds: 2,
            processorAttempts: attempts,
            bullMqAttemptsMade: job?.attemptsMade,
            elapsedMs: Date.now() - startedAt,
            jobResult: result,
            oneCompletion: job?.returnvalue?.processed === true,
            retryVerified: attempts === 2 && job?.attemptsMade === 2 && job?.returnvalue?.processed === true
        }
        const label = String(process.env.BENCHMARK_LABEL || "run").replace(/[^a-zA-Z0-9_-]/g, "_")
        const outputPath = path.join(__dirname, "results", `queue-retry-${runId}-${label}.json`)
        fs.writeFileSync(outputPath, JSON.stringify(output, null, 2), { flag: "w", mode: 0o600 })
        process.stdout.write(JSON.stringify(output, null, 2) + "\n")
        if (!output.retryVerified) process.exitCode = 1
        await queue.obliterate({ force: true })
    } finally {
        const clients = await Promise.allSettled([worker.client, events.client, queue.client])
        await Promise.race([
            Promise.allSettled([worker.close(), events.close(), queue.close()]),
            new Promise(resolve => setTimeout(resolve, 5000))
        ])
        for (const result of clients) if (result.status === "fulfilled") result.value?.disconnect?.()
        baseConnection?.disconnect?.()
    }
}

main().catch(error => {
    console.error(`Queue retry check failed: ${error.message}`)
    process.exitCode = 1
}).finally(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 0)
})
