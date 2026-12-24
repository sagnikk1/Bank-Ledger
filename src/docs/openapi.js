const accountId = {
    name: "accountId", in: "path", required: true,
    schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }
}
const transactionId = {
    name: "transactionId", in: "path", required: true,
    schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" }
}
const idempotencyKey = { type: "string", minLength: 1, maxLength: 200 }
const errorResponse = {
    description: "Request failed",
    content: {
        "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
            example: { message: "Request failed", requestId: "8f337b78-3f83-4e3e-a65f-f2bab030ab3e" }
        }
    }
}
const authenticated = [{ bearerAuth: [] }, { cookieAuth: [] }]
const jsonBody = schema => ({
    required: true,
    content: { "application/json": { schema } }
})

module.exports = {
    openapi: "3.0.3",
    info: {
        title: "Backend Ledger API",
        version: "1.0.0",
        description: "Account, transaction, reversal, and administrative ledger endpoints."
    },
    servers: [{ url: "/", description: "Current backend origin" }],
    tags: [
        { name: "Health" }, { name: "Authentication" }, { name: "Accounts" },
        { name: "Transactions" }, { name: "Administration" }
    ],
    paths: {
        "/": {
            get: { tags: ["Health"], summary: "Service root", responses: { 200: { description: "Service is running" } } }
        },
        "/health": {
            get: { tags: ["Health"], summary: "Liveness and MongoDB readiness", responses: { 200: { description: "API and MongoDB ready" }, 503: errorResponse } }
        },
        "/health/live": {
            get: { tags: ["Health"], summary: "Process liveness", responses: { 200: { description: "API process is alive" } } }
        },
        "/health/ready": {
            get: { tags: ["Health"], summary: "MongoDB readiness", responses: { 200: { description: "API can serve financial requests" }, 503: errorResponse } }
        },
        "/health/components": {
            get: { tags: ["Health"], summary: "MongoDB and optional Redis health", responses: { 200: { description: "Component health statuses" }, 503: errorResponse } }
        },
        "/api/auth/register": {
            post: {
                tags: ["Authentication"], summary: "Register a user",
                requestBody: jsonBody({ $ref: "#/components/schemas/RegisterRequest" }),
                responses: { 201: { description: "User created; token is returned and set as an HttpOnly cookie" }, 400: errorResponse, 422: errorResponse, 429: errorResponse }
            }
        },
        "/api/auth/login": {
            post: {
                tags: ["Authentication"], summary: "Log in",
                requestBody: jsonBody({ $ref: "#/components/schemas/LoginRequest" }),
                responses: { 200: { description: "Authenticated; token is returned and set as an HttpOnly cookie" }, 400: errorResponse, 401: errorResponse, 429: errorResponse }
            }
        },
        "/api/auth/logout": {
            post: {
                tags: ["Authentication"], summary: "Log out and blacklist supplied current token",
                description: "Accepts a token from the HttpOnly cookie or Bearer authorization header; no token is an idempotent logout.",
                responses: { 200: { description: "Logged out and cookie cleared" }, 401: errorResponse, 403: errorResponse }
            }
        },
        "/api/accounts": {
            post: {
                tags: ["Accounts"], summary: "Create an account", security: authenticated,
                responses: { 201: { description: "Account created" }, 401: errorResponse }
            },
            get: {
                tags: ["Accounts"], summary: "List current user's accounts", security: authenticated,
                responses: { 200: { description: "Owned accounts" }, 401: errorResponse }
            }
        },
        "/api/accounts/balance/{accountId}": {
            get: {
                tags: ["Accounts"], summary: "Get an owned account balance", security: authenticated,
                parameters: [accountId],
                responses: { 200: { description: "Ledger-derived balance" }, 400: errorResponse, 404: errorResponse }
            }
        },
        "/api/accounts/{accountId}/ledger": {
            get: {
                tags: ["Accounts"], summary: "Get cursor-paginated ledger history", security: authenticated,
                parameters: [
                    accountId,
                    { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
                    { name: "before", in: "query", description: "Return entries with an ObjectId below this cursor", schema: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } }
                ],
                responses: { 200: { description: "Ledger page and optional nextCursor" }, 400: errorResponse, 404: errorResponse }
            }
        },
        "/api/accounts/{accountId}/status": {
            put: {
                tags: ["Accounts"], summary: "Freeze, unfreeze, or close an account (system user only)", security: authenticated,
                parameters: [accountId],
                requestBody: jsonBody({
                    type: "object", required: ["status"],
                    properties: { status: { type: "string", enum: ["ACTIVE", "FROZEN", "CLOSED"] } }
                }),
                responses: { 200: { description: "Account status changed and audited" }, 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse }
            }
        },
        "/api/transactions": {
            post: {
                tags: ["Transactions"], summary: "Transfer between owned and existing accounts", security: authenticated,
                requestBody: jsonBody({ $ref: "#/components/schemas/TransferRequest" }),
                responses: { 201: { description: "Transfer completed" }, 202: { description: "Idempotent transaction is still processing" }, 400: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse, 503: errorResponse }
            }
        },
        "/api/transactions/system/initial-funds": {
            post: {
                tags: ["Transactions"], summary: "Create system-user initial funds transfer (system user only)", security: authenticated,
                requestBody: jsonBody({
                    type: "object", required: ["toAccount", "amount", "idempotencyKey"],
                    properties: {
                        toAccount: { type: "string", pattern: "^[a-fA-F0-9]{24}$" },
                        amount: { type: "number", exclusiveMinimum: 0, multipleOf: 0.01 },
                        idempotencyKey
                    }
                }),
                responses: { 201: { description: "Initial funds transfer completed" }, 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse }
            }
        },
        "/api/transactions/{transactionId}/reversal": {
            post: {
                tags: ["Transactions"], summary: "Reverse a completed transaction with compensating ledger entries", security: authenticated,
                parameters: [transactionId],
                requestBody: jsonBody({ type: "object", required: ["idempotencyKey"], properties: { idempotencyKey } }),
                responses: { 201: { description: "Reversal completed" }, 400: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse, 503: errorResponse }
            }
        },
        "/api/admin/reconciliation": {
            get: {
                tags: ["Administration"], summary: "Run read-only ledger reconciliation (system user only)", security: authenticated,
                responses: { 200: { description: "Structured reconciliation report" }, 401: errorResponse, 403: errorResponse, 503: errorResponse }
            }
        }
    },
    components: {
        securitySchemes: {
            bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
            cookieAuth: { type: "apiKey", in: "cookie", name: "token" }
        },
        schemas: {
            Error: { type: "object", properties: { message: { type: "string" }, requestId: { type: "string" } } },
            RegisterRequest: {
                type: "object", required: ["email", "name", "password"],
                properties: {
                    email: { type: "string", format: "email", maxLength: 254 },
                    name: { type: "string", minLength: 1, maxLength: 100 },
                    password: { type: "string", minLength: 6, maxLength: 128, writeOnly: true }
                }
            },
            LoginRequest: {
                type: "object", required: ["email", "password"],
                properties: {
                    email: { type: "string", format: "email", maxLength: 254 },
                    password: { type: "string", maxLength: 128, writeOnly: true }
                }
            },
            TransferRequest: {
                type: "object", required: ["fromAccount", "toAccount", "amount", "idempotencyKey"],
                properties: {
                    fromAccount: { type: "string", pattern: "^[a-fA-F0-9]{24}$" },
                    toAccount: { type: "string", pattern: "^[a-fA-F0-9]{24}$" },
                    amount: { type: "number", exclusiveMinimum: 0, multipleOf: 0.01, description: "Positive INR amount with at most two decimals" },
                    idempotencyKey: { ...idempotencyKey }
                }
            }
        }
    }
}
