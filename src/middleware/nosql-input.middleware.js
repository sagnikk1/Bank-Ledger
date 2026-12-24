const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"])

function hasUnsafeKeys(value, depth = 0) {
    if (depth > 20) return true
    if (!value || typeof value !== "object") return false
    for (const [key, child] of Object.entries(value)) {
        if (key.startsWith("$") || key.includes(".") || FORBIDDEN_KEYS.has(key)) return true
        if (hasUnsafeKeys(child, depth + 1)) return true
    }
    return false
}

function rejectNoSqlInput(req, res, next) {
    if (hasUnsafeKeys(req.body) || hasUnsafeKeys(req.query) || hasUnsafeKeys(req.params)) {
        return res.status(400).json({ message: "Request contains unsupported query operators or property names", requestId: req.id })
    }
    return next()
}

module.exports = { rejectNoSqlInput, hasUnsafeKeys }
