const express = require("express")
const authController = require("../controllers/auth.controller")
const { validateRegistration, validateLogin } = require("../middleware/request-validation.middleware")

const router = express.Router()


/* POST /api/auth/register */
router.post("/register", validateRegistration, authController.userRegisterController)


/* POST /api/auth/login */
router.post("/login", validateLogin, authController.userLoginController)

/**
 * - POST /api/auth/logout
 */
router.post("/logout", authController.userLogoutController)



module.exports = router
