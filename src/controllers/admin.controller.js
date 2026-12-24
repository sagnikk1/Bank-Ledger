const { reconcileLedger } = require("../services/reconciliation.service")
const { writeAuditEvent } = require("../services/audit.service")

async function reconciliationController(req, res) {
    const report = await reconcileLedger()
    await writeAuditEvent(req, {
        action: "RECONCILIATION_RUN",
        outcome: report.clean ? "SUCCESS" : "FAILURE",
        metadata: { clean: report.clean, summary: report.summary }
    })
    return res.status(200).json(report)
}

module.exports = { reconciliationController }
