require("dotenv").config()
const connectToDB = require("../src/config/db")
const { createNotificationWorkers, closeNotificationWorkers } = require("../src/services/notification-worker")
const { validateMongoConfig, validateRedisConfig, validateEmailConfig } = require("../src/config/env")
const logger = require("../src/utils/logger")

let workerSet
let shuttingDown = false
async function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    if (workerSet) await closeNotificationWorkers(workerSet)
    await require("mongoose").disconnect()
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown().catch(error => {
    logger.error("worker_shutdown_failed", { service: "financial-notification-worker", error })
    process.exitCode = 1
}))

try { validateMongoConfig(); validateRedisConfig(); validateEmailConfig() }
catch (error) {
    logger.error("notification_worker_configuration_invalid", { error })
    process.exitCode = 1
    return
}

connectToDB().then(() => { workerSet = createNotificationWorkers() }).catch(error => {
    logger.error("notification_worker_fatal", { service: "financial-notification-worker", error })
    process.exitCode = 1
})
