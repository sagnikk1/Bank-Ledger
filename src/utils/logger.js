const REDACTED = "[REDACTED]"

function scrubString(value) {
    return String(value)
        .replace(/(authorization|cookie|password|token|secret|refresh[_-]?token|client[_-]?secret)\s*[:=]\s*[^\s,;]+/gi, `$1=${REDACTED}`)
        .replace(/mongodb(?:\+srv)?:\/\/[^\s@]+@/gi, "mongodb://[REDACTED]@")
        .replace(/redis(?:s)?:\/\/[^\s@]+@/gi, "redis://[REDACTED]@")
}

function sanitize(value, key = "", seen = new WeakSet()) {
    if (/authorization|cookie|password|token|secret|credential|email/i.test(key)) return REDACTED
    if (typeof value === "string") return scrubString(value)
    if (value instanceof Error) return { name: value.name, message: scrubString(value.message), code: value.code }
    if (!value || typeof value !== "object") return value
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    if (Array.isArray(value)) return value.map(item => sanitize(item, "", seen))
    return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, sanitize(childValue, childKey, seen)]))
}

function write(level, message, fields = {}) {
    const record = sanitize({ level, message, service: process.env.SERVICE_NAME || "backend-ledger-api", timestamp: new Date().toISOString(), ...fields })
    const output = JSON.stringify(record)
    if (level === "error") console.error(output)
    else if (level === "warn") console.warn(output)
    else console.log(output)
}

module.exports = {
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
    sanitize
}
