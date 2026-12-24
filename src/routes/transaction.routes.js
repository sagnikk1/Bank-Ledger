const { Router } = require('express');
const authMiddleware = require('../middleware/auth.middleware');
const transactionController = require("../controllers/transaction.controller")
const { validateJsonObject } = require("../middleware/request-validation.middleware")

const transactionRoutes = Router();

/**
 * - POST /api/transactions/
 * - Create a new transaction
 */

transactionRoutes.post("/", authMiddleware.authMiddleware, validateJsonObject, transactionController.createTransaction)


/**
 * - POST /api/transactions/system/initial-funds
 * - Create initial funds transaction from system user
 */
transactionRoutes.post("/system/initial-funds", authMiddleware.authSystemUserMiddleware, validateJsonObject, transactionController.createInitialFundsTransaction)

/** Reverse an eligible completed transaction with compensating ledger entries. */
transactionRoutes.post("/:transactionId/reversal", authMiddleware.authMiddleware, validateJsonObject, transactionController.reverseTransaction)

module.exports = transactionRoutes;
