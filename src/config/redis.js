const IORedis = require("ioredis")
const logger = require("../utils/logger")

function redisOptions() {
    const options = {
        connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 5000,
        maxRetriesPerRequest: null,
        enableReadyCheck: true,
        retryStrategy: attempt => Math.min(attempt * 250, 5000),
        ...(process.env.REDIS_USERNAME ? { username: process.env.REDIS_USERNAME } : {}),
        ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {})
    }
    if (process.env.REDIS_TLS === "true") options.tls = {}
    return options
}

function createRedisConnection(overrides = {}) {
    const { url, ...optionOverrides } = overrides
    const options = { ...redisOptions(), ...optionOverrides }
    const connectionUrl = url || process.env.REDIS_URL
    const connection = connectionUrl
        ? new IORedis(connectionUrl, options)
        : new IORedis({ host: process.env.REDIS_HOST || "127.0.0.1", port: Number(process.env.REDIS_PORT) || 6379, ...options })
    connection.on("error", error => logger.error("redis_connection_error", { service: "redis", error }))
    return connection
}

module.exports = { createRedisConnection }
