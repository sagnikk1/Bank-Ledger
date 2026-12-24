// Read-only by default. --apply is restricted to an explicitly named disposable database.
require("dotenv").config()
const mongoose = require("mongoose")
const outbox = require("../src/models/outboxEvent.model")
const delivery = require("../src/models/notificationDelivery.model")

async function main() {
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required")
    await mongoose.connect(process.env.MONGO_URI)
    const db = mongoose.connection.db
    const apply = process.argv.includes("--apply")
    if (apply) {
        const exactName = process.env.DISPOSABLE_DB_NAME
        if (!exactName || exactName !== db.databaseName || !/(test|dev|disposable)/i.test(db.databaseName)) {
            throw new Error("Refusing migration: DISPOSABLE_DB_NAME must exactly match the connected disposable database name")
        }
    }
    const names = [outbox.collection.name, delivery.collection.name]
    const duplicateDeliveries = await db.collection(delivery.collection.name).aggregate([
        { $group: { _id: "$event", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 20 }
    ]).toArray().catch(error => error.codeName === "NamespaceNotFound" ? [] : Promise.reject(error))
    const existing = await Promise.all(names.map(async name => {
        try { return await db.collection(name).indexes() }
        catch (error) { if (error.codeName === "NamespaceNotFound") return []; throw error }
    }))
    console.log(JSON.stringify({ database: db.databaseName, mode: apply ? "apply" : "dry-run", duplicateDeliveryEvents: duplicateDeliveries, collections: names.map((name, index) => ({ name, indexes: existing[index].map(({ name: indexName, key, unique }) => ({ name: indexName, key, unique: Boolean(unique) })) })) }, null, 2))
    if (!apply) return
    if (duplicateDeliveries.length) throw new Error("Resolve duplicate notification delivery records before creating the unique event index")
    await outbox.createIndexes()
    await delivery.createIndexes()
    const deliveryIndexes = await db.collection(delivery.collection.name).indexes()
    if (!deliveryIndexes.some(index => index.unique && index.key?.event === 1)) throw new Error("Notification delivery unique event index was not created")
}

main().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => mongoose.disconnect())
