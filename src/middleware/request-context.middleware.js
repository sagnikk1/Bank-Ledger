const crypto = require("crypto")
const logger = require("../utils/logger")

function requestContext(req, res, next) {
    const candidate = req.get("x-request-id")
    req.id = typeof candidate === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(candidate)
        ? candidate
        : crypto.randomUUID()
    res.setHeader("X-Request-ID", req.id)
    const startedAt = process.hrtime.bigint()
    res.on("finish", () => {
        const route = req.route?.path
        logger.info("http_request", {
            requestId: req.id,
            method: req.method,
            route: route ? `${req.baseUrl || ""}${route}` : "unmatched",
            status: res.statusCode,
            durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6
        })
    })
    next()
}

module.exports = requestContext
