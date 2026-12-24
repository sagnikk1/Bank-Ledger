require("dotenv").config()

const app = require("./src/app")
const connectToDB = require("./src/config/db")
const { validateApiConfig } = require("./src/config/env")
const logger = require("./src/utils/logger")

const port = Number(process.env.PORT) || 3000

try { validateApiConfig() }
catch (error) {
    logger.error("api_configuration_invalid", { error })
    process.exitCode = 1
    return
}

connectToDB()
    .then(() => app.listen(port, () => logger.info("api_listening", { port })))
    .catch(error => {
        logger.error("api_startup_failed", { error })
        process.exitCode = 1
    })
