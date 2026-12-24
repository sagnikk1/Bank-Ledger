const { Router } = require("express")
const authMiddleware = require("../middleware/auth.middleware")
const adminController = require("../controllers/admin.controller")

const router = Router()
router.get("/reconciliation", authMiddleware.authSystemUserMiddleware, adminController.reconciliationController)

module.exports = router
