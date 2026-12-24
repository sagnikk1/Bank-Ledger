const test = require("node:test")
const assert = require("node:assert/strict")
const { amountInPaise } = require("../src/utils/money")
const mongoose = require("mongoose")
const Transaction = require("../src/models/transaction.model")
const Ledger = require("../src/models/ledger.model")

test("parses rupee amounts into exact integer paise", () => {
    assert.equal(amountInPaise("1"), 100)
    assert.equal(amountInPaise("0.1"), 10)
    assert.equal(amountInPaise("12.34"), 1234)
    assert.equal(amountInPaise(12.34), 1234)
})

test("rejects zero, negative, non-finite, over-precision and unsafe amounts", () => {
    for (const value of ["0", "0.00", "-1", ".25", "01.00", "1.001", "1e3", NaN, Infinity, 0, -0.01, "90071992547409.92"]) {
        assert.equal(amountInPaise(value), null, `expected ${String(value)} to be rejected`)
    }
})

test("rejects missing and unsupported amount types", () => {
    for (const value of [undefined, null, "", "   ", true, {}, []]) assert.equal(amountInPaise(value), null)
})

test("transaction and ledger schemas reject invalid precision and retain exact paise", async () => {
    const id = () => new mongoose.Types.ObjectId()
    const transaction = new Transaction({
        fromAccount: id(), toAccount: id(), amount: 0.29, amountPaise: 29,
        idempotencyKey: "key-1", idempotencyUser: id(), requestFingerprint: "fingerprint"
    })
    await transaction.validate()
    transaction.amount = 0.291
    await assert.rejects(transaction.validate(), error => Boolean(error.errors.amount))
    transaction.amount = 0.29
    transaction.amountPaise = 30
    await assert.rejects(transaction.validate(), error => Boolean(error.errors.amountPaise))

    const ledger = new Ledger({ account: id(), amount: 0.29, amountPaise: 29, transaction: id(), type: "DEBIT" })
    await ledger.validate()
    ledger.amountPaise = 29.5
    await assert.rejects(ledger.validate(), error => Boolean(error.errors.amountPaise))
    ledger.amountPaise = 30
    await assert.rejects(ledger.validate(), error => Boolean(error.errors.amountPaise))
})

test("idempotency index is unique and scoped by authenticated user", () => {
    const indexes = Transaction.schema.indexes()
    assert.ok(indexes.some(([keys, options]) => options.unique && keys.idempotencyUser === 1 && keys.idempotencyKey === 1))
    assert.equal(Transaction.schema.options.autoIndex, false)
})
