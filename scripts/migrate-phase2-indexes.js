// Read-only preflight unless --apply is explicitly provided for a named disposable database.
require("dotenv").config()
const mongoose = require("mongoose")
const transactionModel = require("../src/models/transaction.model")
const ledgerModel = require("../src/models/ledger.model")
const auditEventModel = require("../src/models/auditEvent.model")

function indexExists(indexes, keys, unique = false) {
    return indexes.some(index => index.unique === unique && Object.keys(keys).length === Object.keys(index.key || {}).length &&
        Object.entries(keys).every(([key, value]) => index.key[key] === value))
}

function scopedIdempotencyIndexExists(indexes) {
    return indexes.some(index => index.unique && index.key?.idempotencyUser === 1 && index.key?.idempotencyKey === 1)
}

function reversalIndexExists(indexes) {
    return indexes.some(index => index.unique && index.key?.reversalOf === 1 &&
        index.partialFilterExpression?.reversalOf?.$type === "objectId")
}

async function indexesOrEmpty(collection) {
    try { return await collection.indexes() }
    catch (error) {
        if (error.codeName === "NamespaceNotFound") return []
        throw error
    }
}

async function main() {
    const apply = process.argv.includes("--apply")
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required")
    await mongoose.connect(process.env.MONGO_URI)
    const db = mongoose.connection.db
    if (!db) throw new Error("MongoDB connection did not select a database")

    if (apply) {
        const exactName = process.env.DISPOSABLE_DB_NAME
        if (!exactName || exactName !== db.databaseName || !/(test|dev|disposable)/i.test(db.databaseName)) {
            throw new Error("Refusing index migration: DISPOSABLE_DB_NAME must exactly match the connected disposable database name")
        }
    }

    const transactions = db.collection(transactionModel.collection.name)
    const ledger = db.collection(ledgerModel.collection.name)
    const [duplicateReversals, duplicateLedgerPairs, transactionIndexes, ledgerIndexes] = await Promise.all([
        transactions.aggregate([
            { $match: { reversalOf: { $type: "objectId" } } },
            { $group: { _id: "$reversalOf", count: { $sum: 1 }, ids: { $push: "$_id" } } },
            { $match: { count: { $gt: 1 } } }, { $limit: 100 }
        ]).toArray(),
        ledger.aggregate([
            { $group: { _id: { transaction: "$transaction", account: "$account", type: "$type" }, count: { $sum: 1 }, ids: { $push: "$_id" } } },
            { $match: { count: { $gt: 1 } } }, { $limit: 100 }
        ]).toArray(),
        indexesOrEmpty(transactions),
        indexesOrEmpty(ledger)
    ])
    const report = {
        database: db.databaseName,
        mode: apply ? "apply" : "dry-run",
        duplicateReversals,
        duplicateLedgerPairs,
        existingScopedIdempotencyIndex: scopedIdempotencyIndexExists(transactionIndexes),
        existingReversalUniqueIndex: reversalIndexExists(transactionIndexes),
        existingLedgerUniqueIndex: indexExists(ledgerIndexes, { transaction: 1, account: 1, type: 1 }, true)
    }
    console.log(JSON.stringify(report, null, 2))
    if (!apply) return
    if (duplicateReversals.length || duplicateLedgerPairs.length) {
        throw new Error("Resolve duplicate reversal references and duplicate ledger entry groups before creating unique indexes")
    }
    if (!report.existingScopedIdempotencyIndex) {
        throw new Error("Phase 1 scoped idempotency index is missing; run its separately reviewed migration first")
    }

    await transactionModel.createIndexes()
    await ledgerModel.createIndexes()
    await auditEventModel.createIndexes()

    const [newTransactionIndexes, newLedgerIndexes] = await Promise.all([
        transactions.indexes(),
        ledger.indexes()
    ])
    if (!reversalIndexExists(newTransactionIndexes) ||
        !indexExists(newLedgerIndexes, { transaction: 1, account: 1, type: 1 }, true)) {
        throw new Error("One or more required Phase 2 unique indexes could not be verified")
    }
}

main()
    .catch(error => { console.error(error); process.exitCode = 1 })
    .finally(() => mongoose.disconnect())
