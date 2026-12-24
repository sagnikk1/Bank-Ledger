const logger = require("../utils/logger")

function notFound(req, res) {
    return res.status(404).json({ message: "Route not found", requestId: req.id })
}

function errorHandler(error, req, res, next) {
    if (res.headersSent) return next(error)
    let status = Number(error.status || error.statusCode) || 500
    if (error.type === "entity.too.large") status = 413
    else if (error.type === "entity.parse.failed" || error instanceof SyntaxError && error.status === 400) status = 400
    else if (error.message === "CORS origin is not allowed") status = 403
    else if (error.name === "ValidationError") status = 400
    else if (error.code === 11000) status = 409
    else if (error.name === "CastError") status = 400
    if (status < 400 || status > 599) status = 500
    logger.error("request_failed", { requestId: req.id, method: req.method, status, error })
    const message = status >= 500 ? "Internal server error" : status === 413 ? "Request body is too large" : status === 400 ? "Invalid request" : status === 403 ? "Request origin is not allowed" : "Request failed"
    return res.status(status).json({ message, requestId: req.id })
}

module.exports = { notFound, errorHandler }
