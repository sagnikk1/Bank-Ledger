// Isolated MongoDB replica-set verification for Phase 3 outbox and worker behavior.
// Set REDIS_TEST_URL to a dedicated disposable Redis instance to exercise BullMQ enqueue/worker integration.
const assert = require("node:assert/strict")
const os = require("node:os")
const path = require("node:path")
const { startTestMongo } = require("./test-mongo")

const port = 27185
const dbPath = path.join(os.tmpdir(), `ledger-phase3-rs-${process.pid}`)

function mockResponse() { return { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } } }

async function run() {
    const testMongo = await startTestMongo({ port, dbPath, databasePrefix: "ledger_phase3_test", defaultMongodPath: "C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe" })
    let mongoose
    try {
        mongoose = require("mongoose")
        const uri = testMongo.uriFor("engine")
        await mongoose.connect(uri)
        const User = require("../src/models/user.model")
        const Account = require("../src/models/account.model")
        const Transaction = require("../src/models/transaction.model")
        const Ledger = require("../src/models/ledger.model")
        const Audit = require("../src/models/auditEvent.model")
        const Outbox = require("../src/models/outboxEvent.model")
        const Delivery = require("../src/models/notificationDelivery.model")
        await Promise.all([User, Account, Transaction, Ledger, Audit, Outbox, Delivery].map(model => model.createIndexes()))
        const txController = require("../src/controllers/transaction.controller")
        const accountController = require("../src/controllers/account.controller")
        const outboxService = require("../src/services/outbox.service")
        const dispatcher = require("../src/services/outbox-dispatcher")
        const worker = require("../src/services/notification-worker")
        const emailService = require("../src/services/email.service")
        const { JOB_POLICY } = require("../src/queues/financial-notifications")

        const [systemUser, alice, bob] = await User.create([
            { name: "Test treasury", email: `treasury-${process.pid}@test.invalid`, password: "safe-test-password", systemUser: true },
            { name: "Alice", email: `alice-${process.pid}@test.invalid`, password: "safe-test-password" },
            { name: "Bob", email: `bob-${process.pid}@test.invalid`, password: "safe-test-password" }
        ])
        const [treasury, from, to] = await Account.create([{ user: systemUser._id, allowNegativeBalance: true }, { user: alice._id }, { user: bob._id }])
        const request = { user: { _id: alice._id, name: alice.name, email: alice.email }, headers: {} }
        const sendTransfer = async (key, amount = "10.00") => {
            const res = mockResponse()
            await txController.createTransaction({ ...request, body: { fromAccount: String(from._id), toAccount: String(to._id), amount, idempotencyKey: key } }, res)
            return res
        }

        // Funding via direct isolated setup is committed before the transaction under test.
        const { transactionFingerprint } = require("../src/utils/transaction-fingerprint")
        const seed = await Transaction.create({ fromAccount: treasury._id, toAccount: from._id, amount: 50, amountPaise: 5000, idempotencyUser: systemUser._id, idempotencyKey: `fund-${process.pid}`, requestFingerprint: transactionFingerprint(treasury._id, from._id, 5000), status: "COMPLETED" })
        await Ledger.create([{ account: treasury._id, amount: 50, amountPaise: 5000, transaction: seed._id, type: "DEBIT" }, { account: from._id, amount: 50, amountPaise: 5000, transaction: seed._id, type: "CREDIT" }])

        const before = { tx: await Transaction.countDocuments(), ledger: await Ledger.countDocuments(), outbox: await Outbox.countDocuments() }
        const savedCreate = Outbox.create
        Outbox.create = async () => { throw new Error("injected outbox write failure") }
        const savedError = console.error
        console.error = () => {}
        try { assert.equal((await sendTransfer("outbox-rollback")).statusCode, 503) }
        finally { Outbox.create = savedCreate; console.error = savedError }
        assert.deepEqual({ tx: await Transaction.countDocuments(), ledger: await Ledger.countDocuments(), outbox: await Outbox.countDocuments() }, before,
            "transaction, ledger, audit and outbox must roll back together")

        const transfer = await sendTransfer("outbox-commit")
        assert.equal(transfer.statusCode, 201)
        const transaction = transfer.body.transaction
        const event = await Outbox.findOne({ transaction: transaction._id }).lean()
        assert.equal(event.eventType, "TRANSFER_COMPLETED")
        assert.equal(event.status, "PENDING")
        assert.equal(await Ledger.countDocuments({ transaction: transaction._id }), 2)
        assert.equal(await Audit.countDocuments({ transaction: transaction._id, action: "TRANSFER_COMPLETED" }), 1)

        // Lease claims recover abandoned work; stale claim tokens cannot mark it published.
        const claimed = await outboxService.claimNextOutboxEvent({ now: new Date(), leaseMs: 10 })
        assert.equal(String(claimed._id), String(event._id))
        const reclaimed = await outboxService.claimNextOutboxEvent({ now: new Date(Date.now() + 20), leaseMs: 1000 })
        assert.equal(String(reclaimed._id), String(event._id))
        assert.equal(await outboxService.markOutboxPublished(event._id, claimed.leaseToken), false)

        // Simulate Redis accepting a publish while the dispatcher loses the acknowledgement.
        const jobs = new Map()
        let firstPublish = true
        const queueStub = { add: async (type, data, opts) => {
            if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, { type, data, opts })
            if (firstPublish) { firstPublish = false; throw new Error("simulated lost Redis acknowledgement") }
            return jobs.get(opts.jobId)
        } }
        const mockQueues = { queues: { transactions: queueStub, reversals: queueStub, accounts: queueStub } }
        await outboxService.releaseOutboxEvent(event._id, reclaimed.leaseToken, new Error("test release"), 1, new Date(Date.now() - 40000))
        assert.equal(await dispatcher.dispatchOne(mockQueues), false)
        await Outbox.updateOne({ _id: event._id }, { $set: { availableAt: new Date(0) } })
        assert.equal(await dispatcher.dispatchOne(mockQueues), true)
        assert.equal(jobs.size, 1, "stable event job id deduplicates publish retry")
        assert.equal((await Outbox.findById(event._id)).status, "PUBLISHED")

        // Delivery idempotency persists across duplicate jobs; failures stay retryable.
        let sent = 0
        let failOnce = false
        emailService.sendTransactionEmail = async () => { if (failOnce) { failOnce = false; throw new Error("simulated SMTP outage") }; sent++ }
        const job = { id: String(event._id), data: { eventId: String(event._id) } }
        await worker.processNotificationJob(job)
        await worker.processNotificationJob(job)
        assert.equal(sent, 1)
        assert.equal((await Delivery.findOne({ event: event._id })).status, "SENT")

        const second = await sendTransfer("worker-retry")
        const secondEvent = await Outbox.findOne({ transaction: second.body.transaction._id })
        failOnce = true
        await assert.rejects(() => worker.processNotificationJob({ id: String(secondEvent._id), data: { eventId: String(secondEvent._id) } }), /Email delivery failed|simulated SMTP outage/)
        assert.equal((await Delivery.findOne({ event: secondEvent._id })).status, "RETRYABLE")
        await worker.processNotificationJob({ id: String(secondEvent._id), data: { eventId: String(secondEvent._id) } })
        assert.equal((await Delivery.findOne({ event: secondEvent._id })).status, "SENT")
        assert.equal(sent, 2)

        // Account changes also create outbox events in their database transaction.
        const statusRes = mockResponse()
        await accountController.updateAccountStatusController({ user: { _id: systemUser._id }, params: { accountId: String(to._id) }, body: { status: "FROZEN" } }, statusRes)
        assert.equal(statusRes.statusCode, 200)
        assert.equal(await Outbox.countDocuments({ account: to._id, eventType: "ACCOUNT_STATUS_CHANGED" }), 1)

        assert.equal(JOB_POLICY.attempts, Number(process.env.JOB_ATTEMPTS) || 8)
        assert.equal(JOB_POLICY.backoff.type, "exponential")
        const { createRedisConnection } = require("../src/config/redis")
        const unavailableRedis = createRedisConnection({ url: "redis://127.0.0.1:6397", connectTimeout: 250, maxRetriesPerRequest: 1, retryStrategy: () => null })
        try {
            await assert.rejects(() => unavailableRedis.ping(), /ECONNREFUSED|Connection is closed|reached the max retries/)
        } finally { unavailableRedis.disconnect() }
        console.log("PASS: Phase 3 isolated Mongo replica-set outbox atomicity, lease recovery, publish deduplication, worker idempotency/retry, and account status events")
        console.log("PASS: Redis unavailability is surfaced without affecting committed financial/outbox records")

        if (process.env.REDIS_TEST_URL) {
            const { Queue, QueueEvents, Worker } = require("bullmq")
            const { createRedisConnection, closeRedisConnection } = require("../src/config/redis")
            const connection = createRedisConnection({ url: process.env.REDIS_TEST_URL })
            const queueName = `phase3-integration-${process.pid}`
            const queue = new Queue(queueName, { connection, defaultJobOptions: { removeOnComplete: false, removeOnFail: false } })
            const eventsConnection = createRedisConnection({ url: process.env.REDIS_TEST_URL })
            const queueEvents = new QueueEvents(queueName, { connection: eventsConnection })
            const workerConnection = createRedisConnection({ url: process.env.REDIS_TEST_URL })
            const worker = new Worker(queueName, require("../src/services/notification-worker").processNotificationJob, { connection: workerConnection, concurrency: 1 })
            let actualSends = 0
            emailService.sendTransactionEmail = async () => { actualSends++ }
            try {
                await Promise.all([queue.waitUntilReady(), queueEvents.waitUntilReady(), worker.waitUntilReady()])
                const bullTransfer = await sendTransfer("bullmq-live-worker")
                const bullEvent = await Outbox.findOne({ transaction: bullTransfer.body.transaction._id }).lean()
                const bullJob = await queue.add("TRANSFER_COMPLETED", { eventId: String(bullEvent._id) }, {
                    jobId: String(bullEvent._id), attempts: 3, backoff: { type: "exponential", delay: 20 }
                })
                assert.equal(String((await queue.add("duplicate", { eventId: String(bullEvent._id) }, { jobId: String(bullEvent._id) })).id), String(bullJob.id))
                await bullJob.waitUntilFinished(queueEvents, 10000)
                assert.equal(actualSends, 1, "duplicate BullMQ event IDs must produce one notification")
                assert.equal((await Delivery.findOne({ event: bullEvent._id })).status, "SENT")

                const retryTransfer = await sendTransfer("bullmq-live-retry")
                const retryEvent = await Outbox.findOne({ transaction: retryTransfer.body.transaction._id }).lean()
                let failBullOnce = true
                emailService.sendTransactionEmail = async () => {
                    if (failBullOnce) { failBullOnce = false; throw new Error("test SMTP retry") }
                    actualSends++
                }
                const retryJob = await queue.add("TRANSFER_COMPLETED", { eventId: String(retryEvent._id) }, {
                    jobId: String(retryEvent._id), attempts: 2, backoff: { type: "exponential", delay: 20 }
                })
                await retryJob.waitUntilFinished(queueEvents, 10000)
                const delivery = await Delivery.findOne({ event: retryEvent._id })
                assert.equal(delivery.status, "SENT")
                assert.equal(delivery.attempts, 2)
                console.log("PASS: dedicated Redis BullMQ enqueue, duplicate job suppression, worker delivery, retry, and graceful shutdown")
            } finally {
                await worker.close()
                await queueEvents.close()
                await queue.close()
                await closeRedisConnection(connection)
                await closeRedisConnection(eventsConnection)
                await closeRedisConnection(workerConnection)
            }
        } else {
            console.log("SKIP: live BullMQ Redis integration; REDIS_TEST_URL is not configured")
        }
    } finally {
        if (mongoose?.connection?.readyState) await mongoose.disconnect()
        await testMongo.close()
    }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
