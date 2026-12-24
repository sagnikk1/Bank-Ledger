# Phase 2 ledger and audit protections

Ledger entries and audit events are append-only through the application models. Mongoose rejects document saves of existing records, query updates/replacements/deletes, and bulk writes containing anything other than inserts. Financial transactions add ledger and audit records in the same MongoDB transaction as the transaction state.

These application guards are not absolute immutability. Code using `Model.collection`, the native MongoDB driver, the MongoDB shell, or a privileged database credential can bypass Mongoose middleware. A MongoDB administrator can also change documents or indexes. Do not run the service with a database owner/root credential.

For the service database user, grant `find` and `insert` on the `ledger` and `auditevents` collections, and omit `update` and `remove`. Keep index creation and database administration in a separate deployment role. MongoDB role enforcement is the database-level protection; the application model guards provide an additional safeguard.

Example MongoDB role definition (substitute the deployment database name):

```javascript
db.createRole({
  role: "ledgerAppendOnly",
  privileges: [
    { resource: { db: "backend-ledger", collection: "ledgers" }, actions: ["find", "insert", "listIndexes"] },
    { resource: { db: "backend-ledger", collection: "auditevents" }, actions: ["find", "insert", "listIndexes"] }
  ],
  roles: []
})
```

Assign this role to a dedicated application user only after removing any broader role that grants update/delete on those collections. Keep the database owner and index migration credentials separate.

The ledger balance remains derived from immutable ledger entries. New entries store integer paise alongside the existing rupee `amount`; older rupee-only entries remain readable without rounding the displayed historical balance. A transfer refuses an old balance that cannot be represented exactly in paise rather than silently rounding it.

Reconciliation is read-only. It reports anomalies and never edits transactions, ledger rows, accounts, or audit events. `allowNegativeBalance` is an immutable provisioning setting for treasury/clearing accounts; ordinary account creation defaults it to `false`. Negative balances are always listed, and unauthorized negative balances are separately treated as invariant violations.

## Phase 2 endpoints and commands

- `POST /api/transactions/:transactionId/reversal` — authenticated owner requests an idempotent compensating reversal.
- `GET /api/accounts/:accountId/ledger?limit=50&before=<entryId>` — owner-only cursor-paginated ledger history.
- `PUT /api/accounts/:accountId/status` — system-user operation for freeze, unfreeze, or closure; transitions are audited and closure is terminal.
- `GET /api/admin/reconciliation` — system-user read-only reconciliation report. The report access itself is recorded in the audit collection.
- `npm run reconcile` — read-only CLI reconciliation; exits with status 2 when discrepancies are reported.
- `npm run migrate:phase2-indexes` — dry-run preflight; use `-- --apply` only with a verified disposable database name.
