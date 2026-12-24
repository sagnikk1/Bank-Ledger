// Proves the migration dry-run is read-only on a new, isolated local MongoDB database.
const assert = require("node:assert/strict")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const { MongoClient, ObjectId } = require("mongodb")
const { startTestMongo } = require("./test-mongo")

const port = 27182
const dbPath = path.join(os.tmpdir(), `ledger-migration-dryrun-${process.pid}`)

async function run() {
    const testMongo = await startTestMongo({ port, dbPath, databasePrefix: "ledger_migration_dryrun_test", defaultMongodPath: "C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe" })
    const uri = testMongo.uriFor("main")
    const databaseName = new URL(uri).pathname.slice(1)
    let client
    try {
        client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 })
        await client.connect()

        const db = client.db(databaseName)
        const accounts = db.collection("accounts")
        const transactions = db.collection("transactions")
        const userId = new ObjectId()
        const fromAccount = new ObjectId()
        const toAccount = new ObjectId()
        await accounts.insertOne({ _id: fromAccount, user: userId })
        await transactions.insertMany([
            { _id: new ObjectId(), fromAccount, toAccount, amount: 42.19, idempotencyKey: "legacy-read-only-check", status: "COMPLETED" },
            { _id: new ObjectId(), fromAccount, toAccount, amount: 42.19, idempotencyKey: " legacy-read-only-check ", status: "COMPLETED" }
        ])
        await transactions.createIndex({ idempotencyKey: 1 }, { unique: true, name: "idempotencyKey_1" })

        const beforeDocuments = await transactions.find({}).sort({ _id: 1 }).toArray()
        const beforeIndexes = await transactions.indexes()
        const migrationPath = path.join(__dirname, "migrate-idempotency.js")
        const env = { ...process.env, MONGO_URI: uri }
        delete env.DISPOSABLE_DB_NAME

        const dryRun = spawnSync(process.execPath, [migrationPath], { encoding: "utf8", env })
        assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout)
        let report
        const jsonStart = dryRun.stdout.indexOf("\n{")
        try { report = JSON.parse(jsonStart < 0 ? dryRun.stdout : dryRun.stdout.slice(jsonStart + 1)) }
        catch (error) { throw new Error(`Migration dry-run did not emit a clean JSON report: ${dryRun.stdout}\n${error.message}`) }
        assert.equal(report.database, databaseName)
        assert.equal(report.mode, "dry-run")
        assert.equal(report.totalTransactions, 2)
        assert.equal(report.documentsNeedingBackfill, 2)
        assert.equal(report.duplicateScopedKeys.length, 1, "duplicate detection must use proposed normalized keys and owners")

        const afterDocuments = await transactions.find({}).sort({ _id: 1 }).toArray()
        const afterIndexes = await transactions.indexes()
        assert.deepEqual(afterDocuments, beforeDocuments, "dry-run changed transaction documents")
        assert.deepEqual(afterIndexes, beforeIndexes, "dry-run changed indexes")

        // Missing keys are fatal and also leave the database untouched.
        await transactions.insertOne({ _id: new ObjectId(), fromAccount, toAccount, amount: 1, status: "COMPLETED" })
        const beforeInvalidRun = await transactions.find({}).sort({ _id: 1 }).toArray()
        const invalidRun = spawnSync(process.execPath, [migrationPath], { encoding: "utf8", env })
        assert.notEqual(invalidRun.status, 0)
        assert.match(invalidRun.stderr, /no valid idempotency key/)
        assert.deepEqual(await transactions.find({}).sort({ _id: 1 }).toArray(), beforeInvalidRun)
        assert.deepEqual(await transactions.indexes(), beforeIndexes)

        console.log("PASS: isolated migration dry-run reported proposed backfills and key collision, made no document/index changes, and refused a missing key")
    } finally {
        await client?.close()
        await testMongo.close()
    }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
