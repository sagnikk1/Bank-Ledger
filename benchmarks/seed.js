const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const { connectBenchmarkDatabase, assertRunId } = require("./safe-database")

const RUN_ID = assertRunId(process.env.BENCHMARK_RUN_ID)
const FUNDING_RUPEES = 100000000
const FUNDING_PAISE = FUNDING_RUPEES * 100

async function main() {
    await connectBenchmarkDatabase()
    const mongoose = require("mongoose")
    const User = require("../src/models/user.model")
    const Account = require("../src/models/account.model")
    const Transaction = require("../src/models/transaction.model")
    const Ledger = require("../src/models/ledger.model")
    const Audit = require("../src/models/auditEvent.model")
    const Outbox = require("../src/models/outboxEvent.model")
    const { transactionFingerprint } = require("../src/utils/transaction-fingerprint")
    const jwt = require("jsonwebtoken")

    const sourceCount = Number(process.env.BENCHMARK_SOURCE_ACCOUNTS || 12)
    if (!Number.isSafeInteger(sourceCount) || sourceCount < 2 || sourceCount > 100) throw new Error("BENCHMARK_SOURCE_ACCOUNTS must be an integer from 2 to 100")
    const suffix = `${RUN_ID}-${crypto.randomBytes(4).toString("hex")}`
    const password = crypto.randomBytes(24).toString("base64url")
    const [user, systemUser] = await User.create([
        { email: `bench-${suffix}@benchmark.invalid`, name: `Benchmark ${suffix}`, password },
        { email: `system-${suffix}@benchmark.invalid`, name: `Benchmark system ${suffix}`, password, systemUser: true }
    ])
    const createdAccounts = await Account.create([
        { user: systemUser._id, currency: "INR", allowNegativeBalance: true },
        ...Array.from({ length: sourceCount }, () => ({ user: user._id, currency: "INR" })),
        { user: user._id, currency: "INR" }, // normal transfer/reversal destination
        { user: user._id, currency: "INR" }, // shared contention source
        { user: user._id, currency: "INR" } // shared contention destination
    ])
    const [capitalAccount, ...customerAccounts] = createdAccounts
    const sourceAccounts = customerAccounts.slice(0, sourceCount)
    const [receiverAccount, hotSourceAccount, hotReceiverAccount] = customerAccounts.slice(sourceCount)

    const session = await mongoose.startSession()
    try {
        await session.withTransaction(async () => {
            const transactionDocs = customerAccounts.map((account, index) => {
                const key = `benchmark:${RUN_ID}:seed:${index}`
                return {
                    fromAccount: capitalAccount._id,
                    toAccount: account._id,
                    amount: FUNDING_RUPEES,
                    amountPaise: FUNDING_PAISE,
                    idempotencyUser: systemUser._id,
                    idempotencyKey: key,
                    requestFingerprint: transactionFingerprint(capitalAccount._id, account._id, FUNDING_PAISE),
                    status: "COMPLETED"
                }
            })
            const transactions = await Transaction.create(transactionDocs, { session, ordered: true })
            const ledgerEntries = []
            const auditEvents = []
            const outboxEvents = []
            transactions.forEach((transaction, index) => {
                const recipient = customerAccounts[index]
                ledgerEntries.push(
                    { account: capitalAccount._id, amount: FUNDING_RUPEES, amountPaise: FUNDING_PAISE, transaction: transaction._id, type: "DEBIT" },
                    { account: recipient._id, amount: FUNDING_RUPEES, amountPaise: FUNDING_PAISE, transaction: transaction._id, type: "CREDIT" }
                )
                auditEvents.push(
                    { actor: systemUser._id, action: "TRANSFER_CREATED", outcome: "SUCCESS", transaction: transaction._id, fromAccount: capitalAccount._id, toAccount: recipient._id, metadata: { amountPaise: FUNDING_PAISE, currency: "INR", benchmarkSeed: true } },
                    { actor: systemUser._id, action: "TRANSFER_COMPLETED", outcome: "SUCCESS", transaction: transaction._id, fromAccount: capitalAccount._id, toAccount: recipient._id, metadata: { amountPaise: FUNDING_PAISE, currency: "INR", benchmarkSeed: true } }
                )
                outboxEvents.push({ eventType: "TRANSFER_COMPLETED", transaction: transaction._id, actor: systemUser._id, payload: { notificationDisabled: true, benchmarkSeed: true } })
            })
            await Ledger.insertMany(ledgerEntries, { session, ordered: true })
            await Audit.insertMany(auditEvents, { session, ordered: true })
            await Outbox.insertMany(outboxEvents, { session, ordered: true })
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } })
    } finally {
        await session.endSession()
    }

    const state = {
        runId: RUN_ID,
        idempotencyPrefix: `benchmark:${RUN_ID}:http:`,
        baseUrl: process.env.BENCHMARK_BASE_URL || "http://127.0.0.1:3200",
        user: { email: user.email, token: jwt.sign({ userId: user._id }, process.env.JWT_SECRET, { expiresIn: "2d" }) },
        accounts: {
            source: sourceAccounts.map(account => String(account._id)),
            receiver: String(receiverAccount._id),
            hotSource: String(hotSourceAccount._id),
            hotReceiver: String(hotReceiverAccount._id),
            customer: customerAccounts.map(account => String(account._id)),
            capital: String(capitalAccount._id)
        },
        seededFunding: { customerAccountCount: customerAccounts.length, rupeesPerAccount: FUNDING_RUPEES },
        createdAt: new Date().toISOString()
    }
    const outputDir = path.join(__dirname, "results")
    fs.mkdirSync(outputDir, { recursive: true })
    const stateFile = path.join(outputDir, `state-${RUN_ID}.json`)
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { flag: "wx", mode: 0o600 })
    process.stdout.write(JSON.stringify({ runId: RUN_ID, database: mongoose.connection.db.databaseName, userId: String(user._id), customerAccounts: customerAccounts.length, openingTransactions: customerAccounts.length, stateFile: path.basename(stateFile) }) + "\n")
}

main().catch(error => {
    console.error(`Benchmark seed failed: ${error.message}`)
    process.exitCode = 1
}).finally(async () => {
    await require("mongoose").disconnect().catch(() => {})
})
