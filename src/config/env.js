function missing(name) { return !String(process.env[name] || "").trim() }

function requireVariables(names, processName) {
    const absent = names.filter(missing)
    if (absent.length) throw new Error(`${processName} configuration missing: ${absent.join(", ")}. Copy .env.example to .env and set local/test values.`)
}

function validateMongoConfig() {
    requireVariables(["MONGO_URI"], "MongoDB")
    if (!/^mongodb(?:\+srv)?:\/\//i.test(process.env.MONGO_URI)) {
        throw new Error("MongoDB configuration invalid: MONGO_URI must start with mongodb:// or mongodb+srv://")
    }
}

function validateApiConfig() {
    validateMongoConfig()
    requireVariables(["JWT_SECRET"], "API")
    if (process.env.JWT_SECRET.trim().length < 32) throw new Error("API configuration invalid: JWT_SECRET must contain at least 32 characters")
    const sameSite = (process.env.COOKIE_SAME_SITE || "lax").toLowerCase()
    if (!["strict", "lax", "none"].includes(sameSite)) throw new Error("API configuration invalid: COOKIE_SAME_SITE must be strict, lax, or none")
    if (sameSite === "none" && process.env.NODE_ENV !== "production" && process.env.COOKIE_SECURE !== "true") {
        throw new Error("API configuration invalid: SameSite=None cookies require COOKIE_SECURE=true")
    }
    const origins = allowedCorsOrigins()
    if (!origins.length || origins.some(origin => origin === "*" || !isOrigin(origin))) {
        throw new Error("API configuration invalid: CORS_ORIGINS must be a comma-separated list of exact http(s) origins; wildcard origins are not allowed")
    }
    const bodyLimit = process.env.BODY_LIMIT || "32kb"
    if (!/^\d+(?:b|kb|mb)?$/i.test(bodyLimit)) throw new Error("API configuration invalid: BODY_LIMIT must be a byte size such as 32kb")
}

function isOrigin(value) {
    try {
        const parsed = new URL(value)
        return ["http:", "https:"].includes(parsed.protocol) && parsed.origin === value
    } catch { return false }
}

function allowedCorsOrigins() {
    return (process.env.CORS_ORIGINS || "http://localhost:5173,http://127.0.0.1:5173")
        .split(",").map(origin => origin.trim()).filter(Boolean)
}

function validateRedisConfig() {
    const redisUrl = process.env.REDIS_URL
    if (redisUrl) {
        if (!/^rediss?:\/\//i.test(redisUrl)) throw new Error("Redis configuration invalid: REDIS_URL must start with redis:// or rediss://")
        return
    }
    requireVariables(["REDIS_HOST"], "Redis")
    if (process.env.REDIS_PORT && (!/^\d+$/.test(process.env.REDIS_PORT) || Number(process.env.REDIS_PORT) < 1 || Number(process.env.REDIS_PORT) > 65535)) {
        throw new Error("Redis configuration invalid: REDIS_PORT must be between 1 and 65535")
    }
}

function validateEmailConfig() {
    const mode = process.env.EMAIL_TRANSPORT || "gmail-oauth"
    if (!new Set(["mock", "smtp", "gmail-oauth"]).has(mode)) throw new Error("Email configuration invalid: EMAIL_TRANSPORT must be mock, smtp, or gmail-oauth")
    if (mode === "mock") return
    requireVariables(["EMAIL_USER"], "Email")
    if (mode === "smtp") {
        requireVariables(["SMTP_HOST", "SMTP_PORT"], "SMTP")
        return
    }
    requireVariables(["CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN"], "Gmail OAuth email")
}

module.exports = { validateMongoConfig, validateApiConfig, validateRedisConfig, validateEmailConfig, allowedCorsOrigins }
