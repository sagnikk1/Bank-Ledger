// Dry-run by default. Before --apply, back up the database and confirm the disposable target.
require("dotenv").config()
const mongoose = require("mongoose")
const { transactionFingerprint } = require("../src/utils/transaction-fingerprint")

function paiseFromStoredTransaction(transaction) {
    if (Number.isSafeInteger(transaction.amountPaise) && transaction.amountPaise > 0) {
        return transaction.amountPaise
    }

    const amount = transaction.amount
    if (!Number.isFinite(amount) || amount <= 0) return null
    const amountPaise = Math.round(amount * 100)
    if (!Number.isSafeInteger(amountPaise) || Math.abs(amount * 100 - amountPaise) > 1e-7) return null
    return amountPaise
}

function hasScopedUniqueIndex(indexes) {
    return indexes.some(index => index.unique === true &&
        index.key?.idempotencyUser === 1 &&
        index.key?.idempotencyKey === 1 &&
        Object.keys(index.key).length === 2)
}

async function main() {
    const apply = process.argv.includes("--apply")
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required")

    await mongoose.connect(process.env.MONGO_URI)
    const db = mongoose.connection.db
    if (!db) throw new Error("MongoDB connection did not select a database")

    if (apply) {
        const confirmedDatabaseName = process.env.DISPOSABLE_DB_NAME
        if (!confirmedDatabaseName || confirmedDatabaseName !== db.databaseName ||
            !/(test|dev|disposable)/i.test(db.databaseName)) {
            throw new Error("Refusing migration: DISPOSABLE_DB_NAME must exactly match the connected database name, and that name must contain test, dev, or disposable")
        }
    }

    const transactions = db.collection("transactions")
    const accounts = db.collection("accounts")
    const docs = await transactions.find({}).toArray()
    const updates = []
    const seenScopedKeys = new Map()
    const duplicateScopedKeys = []

    for (const transaction of docs) {
        if (typeof transaction.idempotencyKey !== "string" || !transaction.idempotencyKey.trim()) {
            throw new Error(`Transaction ${transaction._id} has no valid idempotency key; refusing to skip this financial record`)
        }
        const proposedKey = transaction.idempotencyKey.trim()
        if (proposedKey.length > 200) {
            throw new Error(`Transaction ${transaction._id} has an idempotency key longer than the supported 200 characters`)
        }

        const sender = await accounts.findOne(
            { _id: transaction.fromAccount },
            { projection: { user: 1 } }
        )
        if (!sender?.user || !transaction.toAccount) {
            throw new Error(`Cannot safely derive the sender and receiver for transaction ${transaction._id}`)
        }

        const amountPaise = paiseFromStoredTransaction(transaction)
        if (amountPaise === null) {
            throw new Error(`Transaction ${transaction._id} has an invalid or non-paise amount; refusing to migrate it`)
        }

        const proposedOwner = sender.user
        const proposedFingerprint = transactionFingerprint(transaction.fromAccount, transaction.toAccount, amountPaise)

        if (transaction.idempotencyUser && transaction.idempotencyUser.toString() !== proposedOwner.toString()) {
            throw new Error(`Transaction ${transaction._id} has an idempotency owner that does not match its sender account`)
        }
        if (transaction.requestFingerprint && transaction.requestFingerprint !== proposedFingerprint) {
            throw new Error(`Transaction ${transaction._id} has a request fingerprint that does not match its payload`)
        }

        const scopedPair = `${proposedOwner.toString()}:${proposedKey}`
        if (seenScopedKeys.has(scopedPair)) {
            duplicateScopedKeys.push({
                user: proposedOwner.toString(),
                key: proposedKey,
                transactions: [seenScopedKeys.get(scopedPair), transaction._id.toString()]
            })
        } else {
            seenScopedKeys.set(scopedPair, transaction._id.toString())
        }

        if (!transaction.idempotencyUser || !transaction.requestFingerprint || transaction.idempotencyKey !== proposedKey) {
            updates.push({
                updateOne: {
                    filter: { _id: transaction._id },
                    update: { $set: {
                        idempotencyUser: proposedOwner,
                        idempotencyKey: proposedKey,
                        requestFingerprint: proposedFingerprint
                    } }
                }
            })
        }
    }

    const report = {
        database: db.databaseName,
        totalTransactions: docs.length,
        documentsNeedingBackfill: updates.length,
        duplicateScopedKeys,
        mode: apply ? "apply" : "dry-run"
    }
    console.log(JSON.stringify(report, null, 2))

    // The dry-run path ends after reads and reporting. It never writes documents or indexes.
    if (!apply) return
    if (duplicateScopedKeys.length) {
        throw new Error("Resolve duplicate proposed user/key pairs before applying the unique index")
    }

    if (updates.length) await transactions.bulkWrite(updates, { ordered: true })

    // Create and verify the replacement before removing the legacy global unique index.
    await transactions.createIndex(
        { idempotencyUser: 1, idempotencyKey: 1 },
        { unique: true, name: "idempotencyUser_1_idempotencyKey_1" }
    )
    const replacementIndexes = await transactions.indexes()
    if (!hasScopedUniqueIndex(replacementIndexes)) {
        throw new Error("Replacement scoped unique index could not be verified; legacy index was kept")
    }

    for (const index of replacementIndexes) {
        if (index.unique === true && Object.keys(index.key || {}).length === 1 && index.key.idempotencyKey === 1) {
            await transactions.dropIndex(index.name)
        }
    }
}

main()
    .catch(error => {
        console.error(error)
        process.exitCode = 1
    })
    .finally(() => mongoose.disconnect())
