const mongoose = require("mongoose")
const transactionModel = require("../models/transaction.model")
const ledgerModel = require("../models/ledger.model")
const auditEventModel = require("../models/auditEvent.model")
const outboxEventModel = require("../models/outboxEvent.model")
const notificationDeliveryModel = require("../models/notificationDelivery.model")
const logger = require("../utils/logger")



async function connectToDB() {
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required")
    await mongoose.connect(process.env.MONGO_URI)
    let transactionIndexes, ledgerIndexes, auditIndexes, outboxIndexes, deliveryIndexes
    try {
        ;[ transactionIndexes, ledgerIndexes, auditIndexes, outboxIndexes, deliveryIndexes ] = await Promise.all([
            mongoose.connection.db.collection(transactionModel.collection.name).indexes(),
            mongoose.connection.db.collection(ledgerModel.collection.name).indexes(),
            mongoose.connection.db.collection(auditEventModel.collection.name).indexes(),
            mongoose.connection.db.collection(outboxEventModel.collection.name).indexes(),
            mongoose.connection.db.collection(notificationDeliveryModel.collection.name).indexes()
        ])
    } catch (error) {
        await mongoose.disconnect()
        throw new Error(`Unable to verify transaction indexes: ${error.message}`)
    }
    const hasScopedUniqueIndex = transactionIndexes.some(index => index.unique === true &&
        index.key?.idempotencyUser === 1 && index.key?.idempotencyKey === 1 && Object.keys(index.key).length === 2)
    const hasReversalUniqueIndex = transactionIndexes.some(index => index.unique === true && index.key?.reversalOf === 1 &&
        index.partialFilterExpression?.reversalOf?.$type === "objectId")
    const hasLedgerUniqueIndex = ledgerIndexes.some(index => index.unique === true && index.key?.transaction === 1 &&
        index.key?.account === 1 && index.key?.type === 1 && Object.keys(index.key).length === 3)
    const hasAuditActorIndex = auditIndexes.some(index => index.key?.actor === 1 && index.key?.createdAt === -1)
    const hasOutboxPendingIndex = outboxIndexes.some(index => index.key?.status === 1 && index.key?.availableAt === 1)
    const hasDeliveryUniqueIndex = deliveryIndexes.some(index => index.unique === true && index.key?.event === 1)
    if (!hasScopedUniqueIndex || !hasReversalUniqueIndex || !hasLedgerUniqueIndex || !hasAuditActorIndex || !hasOutboxPendingIndex || !hasDeliveryUniqueIndex) {
        await mongoose.disconnect()
        throw new Error("Required Phase 1/2/3 indexes are missing; review the documented index migrations and run them against the intended database")
    }
    logger.info("mongodb_connected", { database: mongoose.connection.name })
}


module.exports = connectToDB
