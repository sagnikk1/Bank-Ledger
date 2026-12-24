require("dotenv").config()
const mongoose = require("mongoose")
const { reconcileLedger } = require("../src/services/reconciliation.service")

async function main() {
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required")
    await mongoose.connect(process.env.MONGO_URI)
    const report = await reconcileLedger()
    console.log(JSON.stringify({ database: mongoose.connection.name, ...report }, null, 2))
    if (!report.clean) process.exitCode = 2
}

main()
    .catch(error => {
        console.error(error)
        process.exitCode = 1
    })
    .finally(() => mongoose.disconnect())
