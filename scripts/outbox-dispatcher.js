require("dotenv").config()
const connectToDB = require("../src/config/db")
const { runDispatcher } = require("../src/services/outbox-dispatcher")
const { validateMongoConfig, validateRedisConfig } = require("../src/config/env")
const logger = require("../src/utils/logger")

const controller = new AbortController()
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => controller.abort())

try { validateMongoConfig(); validateRedisConfig() }
catch (error) {
    logger.error("outbox_dispatcher_configuration_invalid", { error })
    process.exitCode = 1
    return
}

connectToDB()
    .then(() => runDispatcher({ signal: controller.signal }))
    .catch(error => { logger.error("outbox_dispatcher_fatal", { error }); process.exitCode = 1 })
    .finally(() => require("mongoose").disconnect())
