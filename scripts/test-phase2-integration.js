// Exercises Phase 2 against a fresh, local MongoDB replica set and two throwaway databases.
const assert = require("node:assert/strict")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const { startTestMongo } = require("./test-mongo")

const port = 27184
const dbPath = path.join(os.tmpdir(), `ledger-phase2-rs-${process.pid}`)

function response() {
    return { statusCode: 200, status(code) { this.statusCode = code; return this }, json(body) { this.body = body; return this } }
}

async function run() {
    const testMongo = await startTestMongo({ port, dbPath, databasePrefix: "ledger_phase2_test", defaultMongodPath: "C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe" })
    const engineUri = testMongo.uriFor("engine")
    const reconUri = testMongo.uriFor("reconciliation")
    let mongoose
    try {
        mongoose = require("mongoose")
        const User = require("../src/models/user.model")
        const Account = require("../src/models/account.model")
        const Transaction = require("../src/models/transaction.model")
        const Ledger = require("../src/models/ledger.model")
        const Audit = require("../src/models/auditEvent.model")
        const transactionController = require("../src/controllers/transaction.controller")
        const accountController = require("../src/controllers/account.controller")
        const { reconcileLedger } = require("../src/services/reconciliation.service")
        const { transactionFingerprint } = require("../src/utils/transaction-fingerprint")
        const emailService = require("../src/services/email.service")
        emailService.sendTransactionEmail = async () => {}

        await mongoose.connect(engineUri)
        await mongoose.connection.dropDatabase()
        await Promise.all([User.createIndexes(), Account.createIndexes(), Transaction.createIndexes(), Ledger.createIndexes(), Audit.createIndexes()])

        const sysUser = await User.create({ name: "System", email: "phase2-system@test.invalid", password: "secret-pass", systemUser: true })
        const alice = await User.create({ name: "Alice", email: "phase2-alice@test.invalid", password: "secret-pass" })
        const bob = await User.create({ name: "Bob", email: "phase2-bob@test.invalid", password: "secret-pass" })
        const admin = await User.create({ name: "Admin", email: "phase2-admin@test.invalid", password: "secret-pass", systemUser: true })
        const [treasury, aliceAccount, bobAccount, bobSpendingAccount, adminAccount] = await Account.create([
            { user: sysUser._id, allowNegativeBalance: true },
            { user: alice._id }, { user: bob._id }, { user: bob._id }, { user: admin._id }
        ])
        const opening = await Transaction.create({
            fromAccount: treasury._id, toAccount: aliceAccount._id, amount: 120, amountPaise: 12000,
            idempotencyUser: sysUser._id, idempotencyKey: "phase2-opening", requestFingerprint: transactionFingerprint(treasury._id, aliceAccount._id, 12000), status: "COMPLETED"
        })
        await Ledger.create([
            { account: treasury._id, amount: 120, amountPaise: 12000, transaction: opening._id, type: "DEBIT" },
            { account: aliceAccount._id, amount: 120, amountPaise: 12000, transaction: opening._id, type: "CREDIT" }
        ], { ordered: true })

        const aliceReq = { user: { _id: alice._id, email: alice.email, name: alice.name }, headers: {} }
        const bobReq = { user: { _id: bob._id, email: bob.email, name: bob.name }, headers: {} }
        process.env.JWT_SECRET = "phase2-integration-secret"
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
        assert.equal((await authorizeSystem(alice)).statusCode, 403)
        assert.equal((await authorizeSystem(admin)).next, true)

        const createdAccountResponse = response()
        await accountController.createAccountController(aliceReq, createdAccountResponse)
        assert.equal(createdAccountResponse.statusCode, 201)
        assert.equal(await Audit.countDocuments({ action: "ACCOUNT_CREATED", account: createdAccountResponse.body.account._id }), 1)
        const callTransfer = async (req, body) => {
            const res = response()
            await transactionController.createTransaction({ ...req, body }, res)
            return res
        }
        const callReverse = async (req, transactionId, idempotencyKey) => {
            const res = response()
            await transactionController.reverseTransaction({ ...req, params: { transactionId: String(transactionId) }, body: { idempotencyKey } }, res)
            return res
        }
        const assertPair = async (transactionId, from, to, amountPaise) => {
            const rows = await Ledger.find({ transaction: transactionId }).lean()
            assert.equal(rows.length, 2)
            assert.deepEqual(rows.map(row => [String(row.account), row.type, row.amountPaise]).sort(), [
                [String(from), "DEBIT", amountPaise], [String(to), "CREDIT", amountPaise]
            ].sort())
        }

        const originalRes = await callTransfer(aliceReq, {
            fromAccount: String(aliceAccount._id), toAccount: String(bobAccount._id), amount: "20.00", idempotencyKey: "phase2-original"
        })
        assert.equal(originalRes.statusCode, 201)
        const originalId = originalRes.body.transaction._id
        await assertPair(originalId, aliceAccount._id, bobAccount._id, 2000)
        const originalBefore = await Transaction.findById(originalId).lean()
        const originalEntriesBefore = await Ledger.find({ transaction: originalId }).sort({ _id: 1 }).lean()
        const originalLedgerEntry = await Ledger.findById(originalEntriesBefore[0]._id)
        await assert.rejects(() => Ledger.updateOne({ _id: originalLedgerEntry._id }, { $set: { amount: 999 } }), /append-only/)
        await assert.rejects(() => Ledger.deleteOne({ _id: originalLedgerEntry._id }), /append-only/)
        await assert.rejects(() => originalLedgerEntry.deleteOne(), /append-only/)
        await assert.rejects(() => originalLedgerEntry.save(), /append-only/)
        await assert.rejects(() => Ledger.bulkWrite([{ deleteOne: { filter: { _id: originalLedgerEntry._id } } }]), /append-only/)
        assert.equal(await Ledger.countDocuments({ transaction: originalId }), 2, "normal application operations must not rewrite original history")

        const afterTransferAudit = await Audit.find({ transaction: originalId }).lean()
        assert.deepEqual(afterTransferAudit.map(event => event.action).sort(), ["TRANSFER_COMPLETED", "TRANSFER_CREATED"])
        assert.ok(afterTransferAudit.every(event => event.outcome === "SUCCESS" && event.actor.toString() === alice._id.toString()))
        assert.ok(!JSON.stringify(afterTransferAudit).includes("phase2-original"), "idempotency keys must not be copied into audit metadata")
        assert.ok(!JSON.stringify(afterTransferAudit).includes("secret-pass"), "credentials must not be recorded")

        const concurrentReversals = await Promise.all([
            callReverse(aliceReq, originalId, "reverse-original"),
            callReverse(aliceReq, originalId, "reverse-original")
        ])
        assert.deepEqual(concurrentReversals.map(item => item.statusCode).sort(), [200, 201])
        const reversal = concurrentReversals.find(item => item.statusCode === 201).body.transaction
        assert.equal(reversal.kind, "REVERSAL")
        assert.equal(String(reversal.reversalOf), String(originalId))
        await assertPair(reversal._id, bobAccount._id, aliceAccount._id, 2000)
        assert.equal(await Transaction.countDocuments({ reversalOf: originalId }), 1)
        assert.deepEqual(await Transaction.findById(originalId).lean(), originalBefore, "reversal must not modify its original transaction")
        assert.deepEqual(await Ledger.find({ transaction: originalId }).sort({ _id: 1 }).lean(), originalEntriesBefore, "reversal must preserve original ledger rows")
        assert.equal(await aliceAccount.getBalance(), 120)
        assert.equal(await bobAccount.getBalance(), 0)
        const firstLedgerPage = response()
        await accountController.getAccountLedgerController({
            params: { accountId: String(aliceAccount._id) }, query: { limit: "2" }, user: aliceReq.user
        }, firstLedgerPage)
        assert.equal(firstLedgerPage.body.entries.length, 2)
        assert.ok(firstLedgerPage.body.nextCursor)
        assert.ok(firstLedgerPage.body.entries.every(entry => String(entry.account) === String(aliceAccount._id)))
        const secondLedgerPage = response()
        await accountController.getAccountLedgerController({
            params: { accountId: String(aliceAccount._id) }, query: { limit: "2", before: firstLedgerPage.body.nextCursor }, user: aliceReq.user
        }, secondLedgerPage)
        assert.equal(new Set([
            ...firstLedgerPage.body.entries.map(entry => String(entry._id)),
            ...secondLedgerPage.body.entries.map(entry => String(entry._id))
        ]).size, firstLedgerPage.body.entries.length + secondLedgerPage.body.entries.length)
        const privateLedger = response()
        await accountController.getAccountLedgerController({
            params: { accountId: String(aliceAccount._id) }, query: {}, user: bobReq.user
        }, privateLedger)
        assert.equal(privateLedger.statusCode, 404)
        const duplicateReverse = await callReverse(aliceReq, originalId, "different-key")
        assert.equal(duplicateReverse.statusCode, 409)
        assert.equal((await callReverse(bobReq, reversal._id, "reverse-reversal")).statusCode, 409)
        const replayReverse = await callReverse(aliceReq, originalId, "reverse-original")
        assert.equal(replayReverse.statusCode, 200)
        assert.equal(String(replayReverse.body.transaction._id), String(reversal._id))
        assert.equal(await Audit.countDocuments({ relatedTransaction: originalId, action: "REVERSAL_COMPLETED" }), 1)

        const unauthorized = await callReverse(bobReq, originalId, "bob-reversal")
        assert.equal(unauthorized.statusCode, 403)

        const partialRes = await callTransfer(aliceReq, {
            fromAccount: String(aliceAccount._id), toAccount: String(bobAccount._id), amount: "5.00", idempotencyKey: "rollback-original"
        })
        const partialOriginal = partialRes.body.transaction
        const beforeFailedReverseTx = await Transaction.countDocuments()
        const beforeFailedReverseLedger = await Ledger.countDocuments()
        const savedLedgerCreate = Ledger.create
        Ledger.create = async (entries, options) => {
            await savedLedgerCreate.call(Ledger, [entries[0]], options)
            throw new Error("phase2 injected failure after reversal debit")
        }
        const savedConsoleError = console.error
        console.error = () => {}
        let failedReversal
        try { failedReversal = await callReverse(aliceReq, partialOriginal._id, "rollback-reversal") }
        finally { Ledger.create = savedLedgerCreate; console.error = savedConsoleError }
        assert.equal(failedReversal.statusCode, 503)
        assert.equal(await Transaction.countDocuments(), beforeFailedReverseTx)
        assert.equal(await Ledger.countDocuments(), beforeFailedReverseLedger)
        assert.equal(await Transaction.countDocuments({ reversalOf: partialOriginal._id }), 0)
        assert.equal((await callReverse(aliceReq, partialOriginal._id, "rollback-reversal")).statusCode, 201,
            "a rolled-back reversal key must remain retryable")

        const raceOriginalRes = await callTransfer(aliceReq, {
            fromAccount: String(aliceAccount._id), toAccount: String(bobAccount._id), amount: "3.00", idempotencyKey: "race-original"
        })
        const raceOriginal = raceOriginalRes.body.transaction
        const reversalRace = await Promise.all([
            callReverse(aliceReq, raceOriginal._id, "race-reversal-a"),
            callReverse(aliceReq, raceOriginal._id, "race-reversal-b")
        ])
        assert.deepEqual(reversalRace.map(item => item.statusCode).sort(), [201, 409])
        assert.equal(await Transaction.countDocuments({ reversalOf: raceOriginal._id }), 1)
        const raceWinner = reversalRace.find(item => item.statusCode === 201)
        await assertPair(raceWinner.body.transaction._id, bobAccount._id, aliceAccount._id, 300)

        const insufficientOriginalRes = await callTransfer(aliceReq, {
            fromAccount: String(aliceAccount._id), toAccount: String(bobAccount._id), amount: "10.00", idempotencyKey: "spent-original"
        })
        const insufficientOriginal = insufficientOriginalRes.body.transaction
        const spendRes = await callTransfer(bobReq, {
            fromAccount: String(bobAccount._id), toAccount: String(bobSpendingAccount._id), amount: "10.00", idempotencyKey: "spend-reversible-funds"
        })
        assert.equal(spendRes.statusCode, 201)
        const beforeInsufficientReversal = await Transaction.countDocuments()
        const insufficientReversal = await callReverse(aliceReq, insufficientOriginal._id, "insufficient-reversal")
        assert.equal(insufficientReversal.statusCode, 409)
        assert.equal(await Transaction.countDocuments(), beforeInsufficientReversal)
        assert.equal(await Transaction.countDocuments({ reversalOf: insufficientOriginal._id }), 0)
        const rejectedTransfer = await callTransfer(aliceReq, {
            fromAccount: String(aliceAccount._id), toAccount: String(bobAccount._id), amount: "999.00", idempotencyKey: "failed-transfer-audit"
        })
        assert.equal(rejectedTransfer.statusCode, 400)
        assert.equal(await Audit.countDocuments({ action: "TRANSFER_FAILED", outcome: "FAILURE", "metadata.reasonCode": "INSUFFICIENT_FUNDS" }), 1)

        const pending = await Transaction.create({
            fromAccount: aliceAccount._id, toAccount: bobAccount._id, amount: 1, amountPaise: 100,
            idempotencyUser: alice._id, idempotencyKey: "pending-no-reverse",
            requestFingerprint: transactionFingerprint(aliceAccount._id, bobAccount._id, 100), status: "PENDING"
        })
        assert.equal((await callReverse(aliceReq, pending._id, "pending-reversal")).statusCode, 409)
        const failed = await Transaction.create({
            fromAccount: aliceAccount._id, toAccount: bobAccount._id, amount: 1, amountPaise: 100,
            idempotencyUser: alice._id, idempotencyKey: "failed-no-reverse",
            requestFingerprint: transactionFingerprint(aliceAccount._id, bobAccount._id, 100), status: "FAILED"
        })
        assert.equal((await callReverse(aliceReq, failed._id, "failed-reversal")).statusCode, 409)

        const auditCountBeforeTamper = await Audit.countDocuments()
        const auditRecord = await Audit.findOne({ transaction: originalId })
        await assert.rejects(() => Audit.updateOne({ _id: auditRecord._id }, { $set: { outcome: "FAILURE" } }), /append-only/)
        await assert.rejects(() => Audit.deleteOne({ _id: auditRecord._id }), /append-only/)
        await assert.rejects(() => Audit.bulkWrite([{ updateOne: { filter: { _id: auditRecord._id }, update: { $set: { outcome: "FAILURE" } } } }]), /append-only/)
        assert.equal(await Audit.countDocuments(), auditCountBeforeTamper)
        assert.ok(await Audit.countDocuments({ action: "REVERSAL_COMPLETED", outcome: "SUCCESS" }) >= 2)
        assert.ok(await Audit.countDocuments({ action: "REVERSAL_FAILED", outcome: "FAILURE" }) >= 3)

        const accountStatusRes = response()
        await accountController.updateAccountStatusController({
            user: { _id: admin._id }, params: { accountId: String(adminAccount._id) }, body: { status: "FROZEN" }
        }, accountStatusRes)
        assert.equal(accountStatusRes.statusCode, 200)
        assert.equal(await Audit.countDocuments({ action: "ACCOUNT_STATUS_CHANGED", account: adminAccount._id, outcome: "SUCCESS" }), 1)
        const unfreezeRes = response()
        await accountController.updateAccountStatusController({
            user: { _id: admin._id }, params: { accountId: String(adminAccount._id) }, body: { status: "ACTIVE" }
        }, unfreezeRes)
        assert.equal(unfreezeRes.statusCode, 200)
        const closeRes = response()
        await accountController.updateAccountStatusController({
            user: { _id: admin._id }, params: { accountId: String(adminAccount._id) }, body: { status: "CLOSED" }
        }, closeRes)
        assert.equal(closeRes.statusCode, 200)
        assert.equal(await Audit.countDocuments({ action: "ACCOUNT_STATUS_CHANGED", account: adminAccount._id, outcome: "SUCCESS" }), 3)
        const reopenRes = response()
        await accountController.updateAccountStatusController({
            user: { _id: admin._id }, params: { accountId: String(adminAccount._id) }, body: { status: "ACTIVE" }
        }, reopenRes)
        assert.equal(reopenRes.statusCode, 409)

        // Fresh second database for reconciliation: first verify valid transfer history is clean.
        await mongoose.disconnect()
        await mongoose.connect(reconUri)
        await mongoose.connection.dropDatabase()
        await Promise.all([User.createIndexes(), Account.createIndexes(), Transaction.createIndexes(), Ledger.createIndexes(), Audit.createIndexes()])
        const reconUser = await User.create({ name: "Recon", email: "recon@test.invalid", password: "secret-pass" })
        const [accountA, accountB] = await Account.create([{ user: reconUser._id }, { user: reconUser._id }])
        const makeTransfer = async (from, to, amount, key) => {
            const transaction = await Transaction.create({
                fromAccount: from, toAccount: to, amount, amountPaise: amount * 100,
                idempotencyUser: reconUser._id, idempotencyKey: key,
                requestFingerprint: transactionFingerprint(from, to, amount * 100), status: "COMPLETED"
            })
            await Ledger.create([
                { account: from, amount, amountPaise: amount * 100, transaction: transaction._id, type: "DEBIT" },
                { account: to, amount, amountPaise: amount * 100, transaction: transaction._id, type: "CREDIT" }
            ], { ordered: true })
            return transaction
        }
        const cleanFirst = await makeTransfer(accountA._id, accountB._id, 12, "clean-a-b")
        const cleanSecond = await makeTransfer(accountB._id, accountA._id, 12, "clean-b-a")
        const cleanReport = await reconcileLedger()
        assert.equal(cleanReport.clean, true, JSON.stringify(cleanReport.summary))
        assert.equal(cleanReport.summary.unbalancedTransactions, 0)
        assert.equal(cleanReport.balanceProjections.configured, false)
        assert.ok(cleanReport.accountBalances.every(row => row.balancePaise === 0))
        assert.equal(String(cleanFirst._id).length, 24)
        assert.equal(String(cleanSecond._id).length, 24)

        const badMissing = await Transaction.create({
            fromAccount: accountA._id, toAccount: accountB._id, amount: 1, amountPaise: 100,
            idempotencyUser: reconUser._id, idempotencyKey: "missing-pair",
            requestFingerprint: transactionFingerprint(accountA._id, accountB._id, 100), status: "COMPLETED"
        })
        const badUnbalanced = await Transaction.create({
            fromAccount: accountA._id, toAccount: accountB._id, amount: 2, amountPaise: 200,
            idempotencyUser: reconUser._id, idempotencyKey: "unbalanced-pair",
            requestFingerprint: transactionFingerprint(accountA._id, accountB._id, 200), status: "COMPLETED"
        })
        await Ledger.create({ account: accountA._id, amount: 2, amountPaise: 200, transaction: badUnbalanced._id, type: "DEBIT" })

        // Disable only the tested uniqueness constraints in this throwaway database to inject corruption.
        await Ledger.collection.dropIndex("ledger_transaction_account_type_unique")
        const duplicateEntry = await Ledger.findOne({ transaction: cleanFirst._id, account: accountA._id, type: "DEBIT" }).lean()
        delete duplicateEntry._id
        await Ledger.collection.insertOne(duplicateEntry)
        const missingTxId = new (require("mongoose").Types.ObjectId)()
        const missingAccountId = new (require("mongoose").Types.ObjectId)()
        await Ledger.collection.insertOne({
            account: missingAccountId, amount: 1, amountPaise: 100, transaction: missingTxId,
            type: "CREDIT", createdAt: new Date(), updatedAt: new Date()
        })

        await Transaction.collection.dropIndex("transaction_reversal_of_unique")
        const invalidReversalParent = new (require("mongoose").Types.ObjectId)()
        await Transaction.collection.insertMany([
            { _id: new (require("mongoose").Types.ObjectId)(), fromAccount: accountB._id, toAccount: accountA._id, amount: 1, amountPaise: 100, idempotencyUser: reconUser._id, idempotencyKey: "dup-rev-1", requestFingerprint: "test", status: "COMPLETED", kind: "REVERSAL", reversalOf: cleanFirst._id },
            { _id: new (require("mongoose").Types.ObjectId)(), fromAccount: accountB._id, toAccount: accountA._id, amount: 1, amountPaise: 100, idempotencyUser: reconUser._id, idempotencyKey: "dup-rev-2", requestFingerprint: "test", status: "COMPLETED", kind: "REVERSAL", reversalOf: cleanFirst._id },
            { _id: new (require("mongoose").Types.ObjectId)(), fromAccount: accountB._id, toAccount: accountA._id, amount: 1, amountPaise: 100, idempotencyUser: reconUser._id, idempotencyKey: "orphan-rev", requestFingerprint: "test", status: "COMPLETED", kind: "REVERSAL", reversalOf: invalidReversalParent }
        ])

        const beforeReconcile = {
            transactions: await Transaction.collection.find({}).sort({ _id: 1 }).toArray(),
            ledger: await Ledger.collection.find({}).sort({ _id: 1 }).toArray(),
            audit: await Audit.collection.find({}).sort({ _id: 1 }).toArray(),
            accounts: await Account.collection.find({}).sort({ _id: 1 }).toArray(),
            txIndexes: await Transaction.collection.indexes(),
            ledgerIndexes: await Ledger.collection.indexes()
        }
        const report = await reconcileLedger()
        assert.equal(report.clean, false)
        assert.ok(report.missingLedgerEntries.some(item => item.transactionId === String(badMissing._id)))
        assert.ok(report.unbalancedTransactions.some(item => item.transactionId === String(badUnbalanced._id)))
        assert.ok(report.duplicateLedgerEntries.length >= 1)
        assert.ok(report.invalidTransactionReferences.some(item => item.transactionId === String(missingTxId)))
        assert.ok(report.invalidAccountReferences.some(item => item.accountId === String(missingAccountId)))
        assert.ok(report.invalidReversalReferences.some(item => item.reversalOf === String(invalidReversalParent)))
        assert.ok(report.duplicateReversals.some(item => item.originalTransactionId === String(cleanFirst._id)))
        assert.ok(report.negativeBalanceViolations.some(item => item.accountId === String(accountA._id)))
        const afterReconcile = {
            transactions: await Transaction.collection.find({}).sort({ _id: 1 }).toArray(),
            ledger: await Ledger.collection.find({}).sort({ _id: 1 }).toArray(),
            audit: await Audit.collection.find({}).sort({ _id: 1 }).toArray(),
            accounts: await Account.collection.find({}).sort({ _id: 1 }).toArray(),
            txIndexes: await Transaction.collection.indexes(),
            ledgerIndexes: await Ledger.collection.indexes()
        }
        assert.deepEqual(afterReconcile, beforeReconcile, "reconciliation must not modify financial records or indexes")
        const cliReport = spawnSync(process.execPath, [path.join(__dirname, "reconcile-ledger.js")], {
            encoding: "utf8",
            env: { ...process.env, MONGO_URI: reconUri }
        })
        assert.equal(cliReport.status, 2, cliReport.stderr || cliReport.stdout)
        assert.match(cliReport.stdout, /"clean": false/)
        const reconAdmin = await User.create({ name: "Recon Admin", email: "recon-admin@test.invalid", password: "secret-pass", systemUser: true })
        const adminController = require("../src/controllers/admin.controller")
        const adminReconciliationResponse = response()
        await adminController.reconciliationController({ user: { _id: reconAdmin._id }, headers: {} }, adminReconciliationResponse)
        assert.equal(adminReconciliationResponse.statusCode, 200)
        assert.equal(await Audit.countDocuments({ action: "RECONCILIATION_RUN", actor: reconAdmin._id, outcome: "FAILURE" }), 1)
        console.log("PASS: reversal, append-only guards, audit atomicity, clean reconciliation, and read-only discrepancy detection")
    } finally {
        if (mongoose?.connection?.readyState) await mongoose.disconnect()
        await testMongo.close()
    }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
