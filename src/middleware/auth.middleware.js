const userModel = require("../models/user.model")
const jwt = require("jsonwebtoken")
const tokenBlackListModel = require("../models/blackList.model")



async function authenticateRequest(req, res, next, { requireSystem = false } = {}) {
    const token = req.cookies?.token || req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[ 1 ]

    if (!token) {
        return res.status(401).json({
            message: "Unauthorized access, token is missing"
        })
    }

    let decoded
    try { decoded = jwt.verify(token, process.env.JWT_SECRET) }
    catch {
        return res.status(401).json({
            message: "Unauthorized access, token is invalid"
        })
    }

    try {
        const userQuery = userModel.findById(decoded.userId)
            .select(requireSystem ? "+systemUser" : "_id")
            .lean()
        const [ isBlacklisted, user ] = await Promise.all([
            tokenBlackListModel.exists({ token }),
            userQuery
        ])
        if (isBlacklisted) {
            return res.status(401).json({
                message: "Unauthorized access, token is invalid"
            })
        }
        if (!user) return res.status(401).json({ message: "Unauthorized access, user no longer exists" })
        if (requireSystem && !user.systemUser) {
            return res.status(403).json({
                message: "Forbidden access, not a system user"
            })
        }
        req.user = user
        return next()
    } catch (error) { return next(error) }
}

async function authMiddleware(req, res, next) {
    return authenticateRequest(req, res, next)
}

async function authSystemUserMiddleware(req, res, next) {
    return authenticateRequest(req, res, next, { requireSystem: true })
}

module.exports = {
    authMiddleware,
    authSystemUserMiddleware
}
