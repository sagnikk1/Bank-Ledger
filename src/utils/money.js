function amountInPaise(value) {
    if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "") return null
    const text = String(value).trim()
    if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(text)) return null
    const [rupees, paise = ""] = text.split(".")
    const amount = Number(rupees) * 100 + Number((paise + "00").slice(0, 2))
    return Number.isSafeInteger(amount) && amount > 0 ? amount : null
}

module.exports = { amountInPaise }
