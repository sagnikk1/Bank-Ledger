const test = require("node:test")
const assert = require("node:assert/strict")
const env = require("../src/config/env")

async function withEnv(values, callback) {
    const keys = new Set([...Object.keys(process.env), ...Object.keys(values)])
    const before = Object.fromEntries([...keys].map(key => [key, process.env[key]]))
    for (const key of keys) delete process.env[key]
    Object.assign(process.env, values)
    try { return await callback() }
    finally {
        for (const key of keys) {
            if (before[key] === undefined) delete process.env[key]
            else process.env[key] = before[key]
        }
    }
}

test("API reports missing MongoDB and JWT configuration clearly", () => {
    withEnv({}, () => assert.throws(env.validateApiConfig, /API|MongoDB configuration missing: MONGO_URI/))
    withEnv({ MONGO_URI: "mongodb://127.0.0.1/test", JWT_SECRET: "short" }, () => {
        assert.throws(env.validateApiConfig, /JWT_SECRET must contain at least 32 characters/)
    })
})

test("API rejects wildcard credentialed CORS origins", () => {
    withEnv({ MONGO_URI: "mongodb://127.0.0.1/test", JWT_SECRET: "secret-string-that-is-at-least-thirty-two-characters", CORS_ORIGINS: "*" }, () => {
        assert.throws(env.validateApiConfig, /wildcard origins are not allowed/)
    })
})

test("workers require Redis connection configuration and validate email transport", () => {
    withEnv({}, () => assert.throws(env.validateRedisConfig, /Redis configuration missing: REDIS_HOST/))
    withEnv({ REDIS_URL: "redis://127.0.0.1:6379" }, () => assert.doesNotThrow(env.validateRedisConfig))
    withEnv({ EMAIL_TRANSPORT: "mock" }, () => assert.doesNotThrow(env.validateEmailConfig))
    withEnv({ EMAIL_TRANSPORT: "smtp", EMAIL_USER: "worker@example.test" }, () => {
        assert.throws(env.validateEmailConfig, /SMTP configuration missing: SMTP_HOST, SMTP_PORT/)
    })
})

test("mock email transport sends without real credentials or a network service", async () => {
    await withEnv({ EMAIL_TRANSPORT: "mock" }, async () => {
        const emailService = require("../src/services/email.service")
        await assert.doesNotReject(emailService.sendTransactionEmail("user@example.test", "Test User", 1.25, "account-test"))
    })
})

test("patched Nodemailer accepts the application's Gmail OAuth2 SMTP configuration", () => {
    const nodemailer = require("nodemailer")
    const transport = nodemailer.createTransport({
        service: "gmail",
        auth: {
            type: "OAuth2",
            user: "ledger@example.test",
            clientId: "test-client",
            clientSecret: "test-secret",
            refreshToken: "test-refresh-token"
        }
    })

    assert.equal(require("nodemailer/package.json").version, "10.6.7")
    assert.equal(transport.transporter.name, "SMTP")
    assert.equal(transport.transporter.options.auth.type, "OAuth2")
    assert.equal(transport.transporter.options.auth.refreshToken, "test-refresh-token")
})
