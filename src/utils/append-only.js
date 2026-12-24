function installAppendOnlyGuards(schema, label) {
    const reject = function () {
        throw new Error(`${label} records are append-only and cannot be modified or deleted`)
    }

    schema.pre("save", function () {
        if (!this.isNew) reject()
    })

    for (const operation of [
        "update", "updateOne", "updateMany", "replaceOne", "findOneAndUpdate",
        "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"
    ]) {
        schema.pre(operation, reject)
    }

    schema.pre("deleteOne", { document: true, query: false }, reject)

    schema.pre("bulkWrite", function (operations) {
        const hasMutation = operations.some(operation => !Object.prototype.hasOwnProperty.call(operation, "insertOne"))
        if (hasMutation) throw new Error(`${label} records are append-only; bulk writes may only append new records`)
    })
}

module.exports = installAppendOnlyGuards
