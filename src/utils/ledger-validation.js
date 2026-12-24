const { amountInPaise } = require("./money")

function amountPaiseFromRecord(record) {
    if (Number.isSafeInteger(record.amountPaise) && record.amountPaise > 0) return record.amountPaise
    return amountInPaise(record.amount)
}

function hasBalancedTransferEntries(transaction, entries) {
    const amountPaise = amountPaiseFromRecord(transaction)
    if (amountPaise === null || entries.length !== 2) return false
    const debit = entries.find(entry => entry.type === "DEBIT")
    const credit = entries.find(entry => entry.type === "CREDIT")
    return Boolean(debit && credit &&
        String(debit.account) === String(transaction.fromAccount) &&
        String(credit.account) === String(transaction.toAccount) &&
        amountPaiseFromRecord(debit) === amountPaise &&
        amountPaiseFromRecord(credit) === amountPaise)
}

module.exports = { amountPaiseFromRecord, hasBalancedTransferEntries }
