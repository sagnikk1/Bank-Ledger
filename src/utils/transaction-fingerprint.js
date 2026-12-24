const crypto = require("crypto")

function transactionFingerprint(fromAccount, toAccount, amountPaise, options = {}) {
    const payload = {
        fromAccount: String(fromAccount),
        toAccount: String(toAccount),
        amountPaise
    }
    if (options.reversalOf) payload.reversalOf = String(options.reversalOf)
    const normalizedRequest = JSON.stringify(payload)
    return crypto.createHash("sha256").update(normalizedRequest).digest("hex")
}

module.exports = { transactionFingerprint }
