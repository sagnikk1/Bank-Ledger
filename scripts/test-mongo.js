const fs = require("node:fs")
const os = require("node:os")
const { spawn } = require("node:child_process")
const { MongoClient } = require("mongodb")

function databaseUri(baseUri, suffix) {
    const parsed = new URL(baseUri)
    const baseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""))
    if (!/(test|dev|disposable)/i.test(baseName)) {
        throw new Error(`Refusing test database use: MONGO_TEST_URI database name '${baseName}' must contain test, dev, or disposable`)
    }
    parsed.pathname = `/${encodeURIComponent(`${baseName}_${suffix}_${process.pid}`)}`
    return parsed.toString()
}

async function verifyReplicaSet(uri) {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 })
    try {
        await client.connect()
        const hello = await client.db("admin").command({ hello: 1 })
        if (!hello.setName || !hello.isWritablePrimary) throw new Error("MONGO_TEST_URI must connect to a writable replica-set primary")
    } finally { await client.close() }
}

async function startTestMongo({ port, dbPath, databasePrefix, defaultMongodPath }) {
    if (process.env.MONGO_TEST_URI) {
        const uriFor = name => databaseUri(process.env.MONGO_TEST_URI, `${databasePrefix}_${name}`)
        await verifyReplicaSet(uriFor("preflight"))
        return { uriFor, close: async () => {} }
    }

    const mongodPath = process.env.MONGOD_PATH || defaultMongodPath
    if (!fs.existsSync(mongodPath)) throw new Error(`mongod not found at '${mongodPath}'; set MONGOD_PATH or provide a dedicated MONGO_TEST_URI`)
    fs.mkdirSync(dbPath, { recursive: false })
    const mongod = spawn(mongodPath, ["--replSet", "rs0", "--port", String(port), "--dbpath", dbPath, "--bind_ip", "127.0.0.1"], {
        windowsHide: true, stdio: "ignore"
    })
    let direct
    try {
        for (let attempt = 0; attempt < 40; attempt++) {
            try {
                direct = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 500 })
                await direct.connect()
                break
            } catch {
                await direct?.close().catch(() => {})
                direct = undefined
                await new Promise(resolve => setTimeout(resolve, 250))
            }
        }
        if (!direct) throw new Error("Disposable MongoDB did not start")
        try { await direct.db("admin").command({ replSetInitiate: { _id: "rs0", members: [{ _id: 0, host: `127.0.0.1:${port}` }] } }) }
        catch (error) { if (error.codeName !== "AlreadyInitialized") throw error }
        let primary = false
        for (let attempt = 0; attempt < 40; attempt++) {
            try { if ((await direct.db("admin").command({ hello: 1 })).isWritablePrimary) { primary = true; break } } catch {}
            await new Promise(resolve => setTimeout(resolve, 250))
        }
        if (!primary) throw new Error("Disposable MongoDB replica set did not elect a primary")
        await direct.close()
        direct = undefined
        return {
            uriFor: name => `mongodb://127.0.0.1:${port}/${databasePrefix}_${name}_${process.pid}?replicaSet=rs0`,
            close: async () => {
                await direct?.close().catch(() => {})
                mongod.kill()
                const exited = await new Promise(resolve => {
                    if (mongod.exitCode !== null) return resolve(true)
                    mongod.once("exit", () => resolve(true))
                    setTimeout(() => resolve(false), 3000)
                })
                if (exited) fs.rmSync(dbPath, { recursive: true, force: true })
            }
        }
    } catch (error) {
        await direct?.close().catch(() => {})
        mongod.kill()
        fs.rmSync(dbPath, { recursive: true, force: true })
        throw error
    }
}

module.exports = { startTestMongo }
