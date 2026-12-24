const test = require("node:test")
const assert = require("node:assert/strict")

let server
let baseUrl
const originalEnv = {}
const testEnv = {
    NODE_ENV: "test",
    JWT_SECRET: "test-only-jwt-secret-with-more-than-32-characters",
    CORS_ORIGINS: "https://frontend.example.test",
    BODY_LIMIT: "128b",
    COOKIE_SAME_SITE: "lax",
    COOKIE_SECURE: "false",
    RATE_LIMIT_MAX: "100",
    AUTH_RATE_LIMIT_WINDOW_MS: "60000",
    AUTH_RATE_LIMIT_MAX: "3"
}

test.before(async () => {
    for (const [key, value] of Object.entries(testEnv)) {
        originalEnv[key] = process.env[key]
        process.env[key] = value
    }
    for (const key of ["REDIS_URL", "REDIS_HOST"]) {
        originalEnv[key] = process.env[key]
        delete process.env[key]
    }
    const app = require("../src/app")
    server = app.listen(0, "127.0.0.1")
    await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject) })
    baseUrl = `http://127.0.0.1:${server.address().port}`
})

test.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    }
})

test("sets security headers and request correlation IDs", async () => {
    const response = await fetch(`${baseUrl}/health/live`, { headers: { "X-Request-ID": "external_request_123" } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("x-request-id"), "external_request_123")
    assert.equal(response.headers.get("x-powered-by"), null)
    assert.equal(response.headers.get("x-content-type-options"), "nosniff")
    assert.ok(response.headers.get("content-security-policy"))
})

test("allows configured CORS origins and rejects unconfigured origins", async () => {
    const allowed = await fetch(`${baseUrl}/health/live`, { headers: { Origin: "https://frontend.example.test" } })
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://frontend.example.test")
    assert.equal(allowed.headers.get("access-control-allow-credentials"), "true")
    const denied = await fetch(`${baseUrl}/health/live`, { headers: { Origin: "https://attacker.example.test" } })
    assert.equal(denied.status, 403)
})

test("rejects NoSQL operators and over-sized JSON with safe errors", async () => {
    const injection = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: { $ne: null }, password: "anything" })
    })
    assert.equal(injection.status, 400)
    assert.match((await injection.json()).message, /unsupported query operators/)
    const tooLarge = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "x".repeat(256) })
    })
    assert.equal(tooLarge.status, 413)
    assert.equal((await tooLarge.json()).message, "Request body is too large")
})

test("requires an allowed Origin for cookie-authenticated mutations", async () => {
    const denied = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST", headers: { Cookie: "token=browser-session" }
    })
    assert.equal(denied.status, 403)
    const allowed = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST", headers: { Cookie: "token=browser-session", Origin: "https://frontend.example.test", "Content-Type": "application/json" }, body: "{}"
    })
    assert.equal(allowed.status, 400)
})

test("applies a stricter authentication rate limit", async () => {
    const request = () => fetch(`${baseUrl}/api/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
    })
    assert.equal((await request()).status, 400)
    assert.equal((await request()).status, 400)
    assert.equal((await request()).status, 429)
})

test("serves OpenAPI paths and configures secure HttpOnly cookies", async () => {
    const openapi = require("../src/docs/openapi")
    for (const path of ["/api/auth/register", "/api/accounts/{accountId}/ledger", "/api/transactions/{transactionId}/reversal", "/api/admin/reconciliation"]) {
        assert.ok(openapi.paths[path], `missing OpenAPI path: ${path}`)
    }
    const specResponse = await fetch(`${baseUrl}/api-docs.json`)
    assert.equal(specResponse.status, 200)
    assert.equal((await specResponse.json()).openapi, "3.0.3")
    const { tokenCookieOptions } = require("../src/controllers/auth.controller")
    const before = process.env.NODE_ENV
    process.env.NODE_ENV = "production"
    try {
        const options = tokenCookieOptions()
        assert.equal(options.httpOnly, true)
        assert.equal(options.secure, true)
        assert.equal(options.sameSite, "lax")
    } finally { process.env.NODE_ENV = before }
})

test("redacts credential and personal fields from structured logs", () => {
    const { sanitize } = require("../src/utils/logger")
    assert.deepEqual(sanitize({ password: "never-log", email: "person@example.test", detail: "refresh_token=secret-value" }), {
        password: "[REDACTED]", email: "[REDACTED]", detail: "refresh_token=[REDACTED]"
    })
})
