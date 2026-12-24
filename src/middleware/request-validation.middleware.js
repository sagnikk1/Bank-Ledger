function objectBody(req, res, next) {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
        return res.status(400).json({ message: "Request body must be a JSON object", requestId: req.id })
    }
    return next()
}

function validateRegistration(req, res, next) {
    const body = req.body || {}
    const email = typeof body.email === "string" ? body.email.trim() : ""
    const name = typeof body.name === "string" ? body.name.trim() : ""
    const password = body.password
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !name || name.length > 100 ||
        typeof password !== "string" || password.length < 6 || password.length > 128) {
        return res.status(400).json({ message: "Valid email, name (1 to 100 characters), and password (6 to 128 characters) are required", requestId: req.id })
    }
    return next()
}

function validateLogin(req, res, next) {
    const body = req.body || {}
    if (typeof body.email !== "string" || body.email.length > 254 || typeof body.password !== "string" || !body.password || body.password.length > 128) {
        return res.status(400).json({ message: "Valid email and password are required", requestId: req.id })
    }
    return next()
}

function validateJsonObject(req, res, next) { return objectBody(req, res, next) }

module.exports = { validateRegistration, validateLogin, validateJsonObject }
