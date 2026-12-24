// Starts a disposable local replica set and exercises the transfer controller end to end.
const assert = require("node:assert/strict")
const os = require("node:os")
const path = require("node:path")
const { startTestMongo } = require("./test-mongo")

const port = 27181
const dbPath = path.join(os.tmpdir(), `ledger-phase1-rs-${process.pid}`)

async function run() {
    const testMongo = await startTestMongo({ port, dbPath, databasePrefix: "ledger_phase1_test", defaultMongodPath: "C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe" })
    let mongoose
    try {
        mongoose = require("mongoose")
        await mongoose.connect(testMongo.uriFor("main"))
        const User = require("../src/models/user.model")
        const Account = require("../src/models/account.model")
        const Transaction = require("../src/models/transaction.model")
        const Ledger = require("../src/models/ledger.model")
        const Outbox = require("../src/models/outboxEvent.model")
        const controller = require("../src/controllers/transaction.controller")
        const { transactionFingerprint } = require("../src/utils/transaction-fingerprint")
        const emailService = require("../src/services/email.service")
        emailService.sendTransactionEmail = async () => { emailCount++ }
        await mongoose.connection.dropDatabase()
        await Promise.all([User.createIndexes(), Account.createIndexes(), Transaction.createIndexes(), Ledger.createIndexes(), Outbox.createIndexes()])

        const systemUser = await User.create({ name: "System", email: "system@test.invalid", password: "password", systemUser: true })
        const senderUser = await User.create({ name: "Sender", email: "sender@test.invalid", password: "password" })
        const otherUser = await User.create({ name: "Other", email: "other@test.invalid", password: "password" })
        const [systemAccount, sender, receiver, outsider] = await Account.create([
            { user: systemUser._id }, { user: senderUser._id }, { user: senderUser._id }, { user: otherUser._id }
        ])
        await Account.create({ user: senderUser._id, currency: "USD" }).then(value => { foreignCurrencyAccount = value })
        const seed = await Transaction.create({
            fromAccount: systemAccount._id, toAccount: sender._id, amount: 100, amountPaise: 10000,
            idempotencyUser: systemUser._id, idempotencyKey: "seed",
            requestFingerprint: transactionFingerprint(systemAccount._id, sender._id, 10000), status: "COMPLETED"
        })
        await Ledger.create({ account: sender._id, amount: 100, amountPaise: 10000, transaction: seed._id, type: "CREDIT" })
        const systemSeed = await Transaction.create({
            fromAccount: systemAccount._id, toAccount: systemAccount._id, amount: 1000, amountPaise: 100000,
            idempotencyUser: systemUser._id, idempotencyKey: "system-seed",
            requestFingerprint: transactionFingerprint(systemAccount._id, systemAccount._id, 100000), status: "COMPLETED"
        })
        await Ledger.create({ account: systemAccount._id, amount: 1000, amountPaise: 100000, transaction: systemSeed._id, type: "CREDIT" })

        const user = { _id: senderUser._id, email: senderUser.email, name: senderUser.name }
        const invoke = async (body, identity = user) => {
            const response = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(value) { this.body = value; return this } }
            await controller.createTransaction({ body, user: identity }, response)
            return response
        }
        const request = (idempotencyKey, overrides = {}) => ({
            fromAccount: String(sender._id), toAccount: String(receiver._id), amount: "5.50", idempotencyKey, ...overrides
        })
        const assertBalancedTransfer = async (transactionId, fromId, toId, amountPaise) => {
            const entries = await Ledger.find({ transaction: transactionId }).lean()
            assert.equal(entries.length, 2, "a committed transfer must have exactly two ledger entries")
            assert.deepEqual(entries.map(entry => [String(entry.account), entry.type, entry.amountPaise]).sort(), [
                [String(fromId), "DEBIT", amountPaise],
                [String(toId), "CREDIT", amountPaise]
            ].sort())
            assert.equal(entries.filter(entry => entry.type === "DEBIT").reduce((sum, entry) => sum + entry.amountPaise, 0),
                entries.filter(entry => entry.type === "CREDIT").reduce((sum, entry) => sum + entry.amountPaise, 0),
                "transfer debit and credit must balance exactly")
        }

        process.env.JWT_SECRET = "phase1-integration-secret"
        const jwt = require("jsonwebtoken")
        const { authSystemUserMiddleware } = require("../src/middleware/auth.middleware")
        const authorizeSystem = async identity => {
            const result = { statusCode: 200, next: false }
            const token = jwt.sign({ userId: identity._id }, process.env.JWT_SECRET)
            const req = { cookies: {}, headers: { authorization: `Bearer ${token}` } }
            const res = { status(code) { result.statusCode = code; return this }, json(body) { result.body = body; return this } }
            await authSystemUserMiddleware(req, res, () => { result.next = true })
            return result
        }
        assert.equal((await authorizeSystem(senderUser)).statusCode, 403)
        assert.equal((await authorizeSystem(systemUser)).next, true)
        const systemResponse = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
        await controller.createInitialFundsTransaction({ body: { toAccount: String(outsider._id), amount: "3.00", idempotencyKey: "initial-funds" }, user: systemUser }, systemResponse)
        assert.equal(systemResponse.statusCode, 201)
        await assertBalancedTransfer(systemResponse.body.transaction._id, systemAccount._id, outsider._id, 300)
        assert.equal(await systemAccount.getBalance(), 997)

        emailCount = 0
        let response = await invoke(request("single"))
        assert.equal(response.statusCode, 201)
        assert.equal(response.body.transaction.status, "COMPLETED")
        assert.equal(response.body.transaction.amountPaise, 550)
        await assertBalancedTransfer(response.body.transaction._id, sender._id, receiver._id, 550)
        assert.equal(await sender.getBalance(), 94.5)
        response = await invoke(request("single"))
        assert.equal(response.statusCode, 200)
        assert.equal((await Transaction.countDocuments({ idempotencyUser: senderUser._id, idempotencyKey: "single" })), 1)
        assert.equal(emailCount, 0, "HTTP transaction processing must not send email inline")
        assert.equal(await Outbox.countDocuments({ transaction: response.body.transaction._id, eventType: "TRANSFER_COMPLETED" }), 1,
            "a committed transfer must enqueue one transactional outbox event")

        response = await invoke(request("single", { amount: "5.51" }))
        assert.equal(response.statusCode, 409)
        response = await invoke(request("foreign"), { _id: otherUser._id, email: otherUser.email, name: otherUser.name })
        assert.equal(response.statusCode, 403)
        response = await invoke(request("bad-id", { toAccount: "not-an-object-id" }))
        assert.equal(response.statusCode, 400)
        response = await invoke(request("bad-precision", { amount: "1.001" }))
        assert.equal(response.statusCode, 400)
        response = await invoke(request("zero-amount", { amount: "0" }))
        assert.equal(response.statusCode, 400)
        response = await invoke(request("missing-receiver", { toAccount: String(new mongoose.Types.ObjectId()) }))
        assert.equal(response.statusCode, 404)
        response = await invoke(request("currency", { toAccount: String(foreignCurrencyAccount._id) }))
        assert.equal(response.statusCode, 400)
        await Account.updateOne({ _id: receiver._id }, { $set: { status: "FROZEN" } })
        response = await invoke(request("frozen"))
        assert.equal(response.statusCode, 400)
        await Account.updateOne({ _id: receiver._id }, { $set: { status: "ACTIVE" } })

        const beforeFailure = await Transaction.countDocuments()
        const beforeFailureLedgers = await Ledger.countDocuments()
        const beforeFailureEmails = emailCount
        const originalCreate = Ledger.create
        const originalConsoleError = console.error
        Ledger.create = async (entries, options) => {
            await originalCreate.call(Ledger, [entries[0]], options)
            throw new Error("injected failure after debit insert")
        }
        console.error = () => {}
        try {
            response = await invoke(request("rollback"))
            assert.equal(response.statusCode, 503)
        } finally { Ledger.create = originalCreate; console.error = originalConsoleError }
        assert.equal(await Transaction.countDocuments(), beforeFailure, "failed transfer transaction must roll back")
        assert.equal(await Ledger.countDocuments(), beforeFailureLedgers, "failed transfer transaction must leave no ledger entries")
        assert.equal(await sender.getBalance(), 94.5)
        assert.equal(emailCount, beforeFailureEmails, "failed transfers must not send notifications")

        const beforeOverdraftTransactions = await Transaction.countDocuments()
        const beforeOverdraftLedgers = await Ledger.countDocuments()
        const concurrent = await Promise.all([
            invoke(request("spend-a", { amount: "80.00" })),
            invoke(request("spend-b", { amount: "80.00" }))
        ])
        assert.deepEqual(concurrent.map(item => item.statusCode).sort(), [201, 400])
        assert.equal(await Transaction.countDocuments(), beforeOverdraftTransactions + 1)
        assert.equal(await Ledger.countDocuments(), beforeOverdraftLedgers + 2)
        assert.equal(await sender.getBalance(), 14.5)
        assert.equal(await Ledger.countDocuments({ account: sender._id, type: "DEBIT" }), 2)
        const overdraftWinner = concurrent.find(item => item.statusCode === 201)
        const overdraftLoser = concurrent.find(item => item.statusCode === 400)
        await assertBalancedTransfer(overdraftWinner.body.transaction._id, sender._id, receiver._id, 8000)
        const losingSpendKey = concurrent.indexOf(overdraftLoser) === 0 ? "spend-a" : "spend-b"
        assert.equal(await Transaction.countDocuments({ idempotencyKey: losingSpendKey }), 0,
            "rejected spend must not persist a transaction")

        const contentionSource = await Account.create({ user: senderUser._id })
        const contentionSeed = await Transaction.create({
            fromAccount: systemAccount._id, toAccount: contentionSource._id, amount: 100, amountPaise: 10000,
            idempotencyUser: systemUser._id, idempotencyKey: "contention-seed",
            requestFingerprint: transactionFingerprint(systemAccount._id, contentionSource._id, 10000), status: "COMPLETED"
        })
        await Ledger.create({ account: contentionSource._id, amount: 100, amountPaise: 10000, transaction: contentionSeed._id, type: "CREDIT" })
        const simultaneous = await Promise.all(Array.from({ length: 8 }, (_, index) => invoke({
            fromAccount: String(contentionSource._id), toAccount: String(receiver._id), amount: "25.00", idempotencyKey: `batch-${index}`
        })))
        const simultaneousSuccesses = simultaneous.filter(item => item.statusCode === 201)
        const simultaneousFailures = simultaneous.filter(item => item.statusCode === 400)
        assert.equal(simultaneousSuccesses.length, 4, "exactly four 25.00 transfers should fit a 100.00 balance")
        assert.equal(simultaneousFailures.length, 4, "remaining simultaneous spends must be rejected as insufficient")
        assert.equal(await contentionSource.getBalancePaise(), 0)
        const contentionEntries = await Ledger.find({ account: contentionSource._id }).lean()
        const contentionDebits = contentionEntries.filter(entry => entry.type === "DEBIT")
        const contentionCredits = contentionEntries.filter(entry => entry.type === "CREDIT")
        assert.equal(contentionDebits.length, 4)
        assert.equal(contentionCredits.length, 1)
        assert.equal(contentionDebits.reduce((sum, entry) => sum + entry.amountPaise, 0), 10000)
        assert.equal(simultaneousSuccesses.length * 2, await Ledger.countDocuments({ transaction: { $in: simultaneousSuccesses.map(item => item.body.transaction._id) } }))
        assert.equal(await Transaction.countDocuments({ idempotencyKey: { $in: Array.from({ length: 8 }, (_, index) => `batch-${index}`) } }), 4,
            "only successful concurrent transfers may persist")
        for (const result of simultaneousSuccesses) {
            await assertBalancedTransfer(result.body.transaction._id, contentionSource._id, receiver._id, 2500)
        }

        const emailsBeforeSameKey = emailCount
        const sameKey = await Promise.all([
            invoke(request("same-key-race", { amount: "1.25" })),
            invoke(request("same-key-race", { amount: "1.25" }))
        ])
        assert.deepEqual(sameKey.map(item => item.statusCode).sort(), [200, 201])
        assert.equal(String(sameKey[0].body.transaction._id), String(sameKey[1].body.transaction._id))
        assert.equal(await Transaction.countDocuments({ idempotencyUser: senderUser._id, idempotencyKey: "same-key-race" }), 1)
        await assertBalancedTransfer(sameKey[0].body.transaction._id, sender._id, receiver._id, 125)
        assert.equal(emailCount, emailsBeforeSameKey, "notifications are processed asynchronously")
        assert.equal(await Outbox.countDocuments({ transaction: sameKey[0].body.transaction._id, eventType: "TRANSFER_COMPLETED" }), 1,
            "concurrent idempotent requests must create one outbox event")

        const accountController = require("../src/controllers/account.controller")
        const balanceResponse = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
        await accountController.getAccountBalanceController({ params: { accountId: String(sender._id) }, user }, balanceResponse)
        assert.equal(balanceResponse.statusCode, 200)
        assert.equal(balanceResponse.body.balance, 13.25)
        const deniedBalance = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
        await accountController.getAccountBalanceController({ params: { accountId: String(outsider._id) }, user }, deniedBalance)
        assert.equal(deniedBalance.statusCode, 404)
        const invalidBalance = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
        await accountController.getAccountBalanceController({ params: { accountId: "bad-id" }, user }, invalidBalance)
        assert.equal(invalidBalance.statusCode, 400)
        const malformedBalance = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
        await accountController.getAccountBalanceController({ params: { accountId: "123456789012" }, user }, malformedBalance)
        assert.equal(malformedBalance.statusCode, 400)
        const legacySubpaiseAccount = await Account.create({ user: senderUser._id })
        await Ledger.collection.insertOne({
            account: legacySubpaiseAccount._id,
            amount: 0.005,
            transaction: new mongoose.Types.ObjectId(),
            type: "CREDIT"
        })
        assert.equal(await legacySubpaiseAccount.getBalance(), 0.005, "legacy display balance must retain its stored rupee precision")
        const beforeLegacyTransfer = await Transaction.countDocuments()
        const beforeLegacyEntries = await Ledger.countDocuments()
        const legacyTransfer = await invoke({
            fromAccount: String(legacySubpaiseAccount._id), toAccount: String(receiver._id), amount: "0.01", idempotencyKey: "legacy-subpaise"
        })
        assert.equal(legacyTransfer.statusCode, 409, "sub-paise legacy balances must not be rounded for spending")
        assert.equal(await Transaction.countDocuments(), beforeLegacyTransfer)
        assert.equal(await Ledger.countDocuments(), beforeLegacyEntries)
        assert.equal(await legacySubpaiseAccount.getBalance(), 0.005)
        console.log("PASS: account ownership, system authorization, validation, idempotency races, rollback, ledger balancing, and concurrent spend controls")
    } finally {
        if (mongoose?.connection?.readyState) await mongoose.disconnect()
        await testMongo.close()
    }
}

let emailCount = 0
let foreignCurrencyAccount
run().catch(error => { console.error(error); process.exitCode = 1 })
