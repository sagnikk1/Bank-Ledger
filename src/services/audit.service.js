const crypto = require("crypto")
const auditEventModel = require("../models/auditEvent.model")
const logger = require("../utils/logger")

function safeRequestId(req) {
    if (!req.auditRequestId) {
        const serverId = typeof req.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(req.id)
            ? req.id
            : crypto.randomUUID()
        Object.defineProperty(req, "auditRequestId", { value: serverId, writable: true, configurable: true })
    }
    return req.auditRequestId
}

async function writeAuditEvent(req, event, session) {
    const record = {
        actor: req.user?._id || null,
        requestId: safeRequestId(req),
        ...event
    }
    if (session) {
        const [created] = await auditEventModel.create([record], { session })
        return created
    }
    return auditEventModel.create(record)
}

async function writeAuditEvents(req, events, session) {
    const actor = req.user?._id || null
    const requestId = safeRequestId(req)
    const records = events.map(event => ({ actor, requestId, ...event }))
    if (session) {
        return auditEventModel.insertMany(records, { session, ordered: true })
    }
    return auditEventModel.insertMany(records, { ordered: true })
}

async function recordFailedAudit(req, event) {
    try {
        return await writeAuditEvent(req, { ...event, outcome: "FAILURE" })
    } catch (error) {
        // A failed attempt must not hide the original response; successful events are written in-session.
        logger.error("failed_financial_audit_not_persisted", { requestId: req.id, error })
    }
}

module.exports = { writeAuditEvent, writeAuditEvents, recordFailedAudit }
