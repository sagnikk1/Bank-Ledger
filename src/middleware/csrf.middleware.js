const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

function cookieCsrfProtection(allowedOrigins) {
    const origins = new Set(allowedOrigins)
    return function csrfProtection(req, res, next) {
        if (SAFE_METHODS.has(req.method) || !req.cookies?.token) return next()
        const origin = req.get("origin")
        if (!origin || !origins.has(origin)) {
            return res.status(403).json({ message: "Cookie-authenticated requests require an allowed Origin", requestId: req.id })
        }
        return next()
    }
}

module.exports = cookieCsrfProtection
