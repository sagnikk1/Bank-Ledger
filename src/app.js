const express = require("express")
const cookieParser = require("cookie-parser")
const mongoose = require("mongoose")
const helmet = require("helmet")
const cors = require("cors")
const { rateLimit } = require("express-rate-limit")
const swaggerUi = require("swagger-ui-express")
const { createRedisConnection } = require("./config/redis")
const { allowedCorsOrigins } = require("./config/env")
const requestContext = require("./middleware/request-context.middleware")
const { rejectNoSqlInput } = require("./middleware/nosql-input.middleware")
const cookieCsrfProtection = require("./middleware/csrf.middleware")
const { notFound, errorHandler } = require("./middleware/error.middleware")
const openapi = require("./docs/openapi")

const app = express()
app.disable("x-powered-by")
const trustProxy = process.env.TRUST_PROXY
if (trustProxy === "true") app.set("trust proxy", 1)
else if (trustProxy && /^\d+$/.test(trustProxy)) app.set("trust proxy", Number(trustProxy))
else if (trustProxy) app.set("trust proxy", trustProxy)

const corsOrigins = new Set(allowedCorsOrigins())
app.use(requestContext)
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            baseUri: ["'self'"],
            fontSrc: ["'self'", "https:", "data:"],
            formAction: ["'self'"],
            frameAncestors: ["'self'"],
            imgSrc: ["'self'", "data:"],
            objectSrc: ["'none'"],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            connectSrc: ["'self'"],
            upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null
        }
    }
}))
app.use(cors({
    origin(origin, callback) {
        if (!origin || corsOrigins.has(origin)) return callback(null, true)
        return callback(new Error("CORS origin is not allowed"))
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-Request-ID"],
    maxAge: 600
}))
const globalLimiter = rateLimit({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
    limit: Number(process.env.RATE_LIMIT_MAX) || 300,
    standardHeaders: true,
    legacyHeaders: false,
    skip: req => req.path.startsWith("/health") || req.path === "/health" || req.path.startsWith("/api-docs"),
    handler: (req, res) => res.status(429).json({ message: "Too many requests", requestId: req.id })
})
app.use("/api", globalLimiter)
app.use(express.json({ limit: process.env.BODY_LIMIT || "32kb", strict: true }))
app.use(cookieParser())
app.use(cookieCsrfProtection([...corsOrigins]))
app.use(rejectNoSqlInput)
const authLimiter = rateLimit({
    windowMs: Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 15 * 60_000,
    limit: Number(process.env.AUTH_RATE_LIMIT_MAX) || 20,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ message: "Too many authentication requests", requestId: req.id })
})

const authRouter = require("./routes/auth.routes")
const accountRouter = require("./routes/account.routes")
const transactionRoutes = require("./routes/transaction.routes")
const adminRoutes = require("./routes/admin.routes")

app.get("/", (req, res) => res.send("Ledger Service is up and running"))
app.get("/health/live", (req, res) => res.status(200).json({ status: "ok", requestId: req.id }))
app.get("/health", (req, res) => {
    const ready = mongoose.connection.readyState === 1
    res.status(ready ? 200 : 503).json({ status: ready ? "ok" : "not_ready", components: { mongodb: ready ? "up" : "down" }, requestId: req.id })
})
app.get("/health/ready", (req, res) => {
    const ready = mongoose.connection.readyState === 1
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not_ready", components: { mongodb: ready ? "up" : "down" }, requestId: req.id })
})
app.get("/health/components", async (req, res) => {
    const mongodb = mongoose.connection.readyState === 1 ? "up" : "down"
    let redis = "not_configured"
    if (process.env.REDIS_URL || process.env.REDIS_HOST) {
        const connection = createRedisConnection({ lazyConnect: true, connectTimeout: 500, maxRetriesPerRequest: 1, retryStrategy: () => null })
        let timer
        try {
            await Promise.race([
                connection.connect().then(() => connection.ping()),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Redis health check timed out")), 750) })
            ])
            redis = "up"
        } catch { redis = "down" }
        finally { clearTimeout(timer); connection.disconnect() }
    }
    return res.status(mongodb === "up" ? 200 : 503).json({ status: mongodb === "up" ? (redis === "down" ? "degraded" : "ok") : "not_ready", components: { mongodb, redis }, requestId: req.id })
})

app.get("/api-docs.json", (req, res) => res.json(openapi))
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openapi, { explorer: true, customSiteTitle: "Backend Ledger API" }))
app.use("/api/auth", authLimiter, authRouter)
app.use("/api/accounts", accountRouter)
app.use("/api/transactions", transactionRoutes)
app.use("/api/admin", adminRoutes)

app.use(notFound)
app.use(errorHandler)

module.exports = app
