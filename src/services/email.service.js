const nodemailer = require("nodemailer")
const logger = require("../utils/logger")

const emailMode = process.env.EMAIL_TRANSPORT || "gmail-oauth"
const timeouts = {
    connectionTimeout: Number(process.env.EMAIL_CONNECTION_TIMEOUT_MS) || 10000,
    greetingTimeout: Number(process.env.EMAIL_GREETING_TIMEOUT_MS) || 10000,
    socketTimeout: Number(process.env.EMAIL_SOCKET_TIMEOUT_MS) || 30000
}
const transporter = emailMode === "mock"
    ? nodemailer.createTransport({ jsonTransport: true })
    : emailMode === "smtp"
        ? nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: Number(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === "true",
            ...(process.env.SMTP_USER ? { auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } } : {}),
            ...timeouts
        })
        : nodemailer.createTransport({
            service: "gmail",
            auth: { type: "OAuth2", user: process.env.EMAIL_USER, clientId: process.env.CLIENT_ID, clientSecret: process.env.CLIENT_SECRET, refreshToken: process.env.REFRESH_TOKEN },
            ...timeouts
        })

async function sendEmail(to, subject, text, html) {
    try {
        const info = await transporter.sendMail({ from: `"Backend Ledger" <${process.env.EMAIL_USER}>`, to, subject, text, html })
        logger.info("email_accepted_by_transport", { messageId: info.messageId })
    } catch (error) {
        // Do not hide SMTP errors: the worker needs them to trigger BullMQ retry.
        throw new Error("Email delivery failed", { cause: error })
    }
}

async function sendRegistrationEmail(userEmail, name) {
    const subject = "Welcome to Backend Ledger!"
    const text = `Hello ${name},\n\nThank you for registering at Backend Ledger. We're excited to have you on board!\n\nBest regards,\nThe Backend Ledger Team`
    const html = `<p>Hello ${name},</p><p>Thank you for registering at Backend Ledger. We're excited to have you on board!</p><p>Best regards,<br>The Backend Ledger Team</p>`
    await sendEmail(userEmail, subject, text, html)
}

async function sendTransactionEmail(userEmail, name, amount, toAccount) {
    const subject = "Transaction Successful!"
    const text = `Hello ${name},\n\nYour transaction of ₹${amount} to account ${toAccount} was successful.\n\nBest regards,\nThe Backend Ledger Team`
    const html = `<p>Hello ${name},</p><p>Your transaction of ₹${amount} to account ${toAccount} was successful.</p><p>Best regards,<br>The Backend Ledger Team</p>`
    await sendEmail(userEmail, subject, text, html)
}

async function sendTransactionFailureEmail(userEmail, name, amount, toAccount) {
    const subject = "Transaction Failed"
    const text = `Hello ${name},\n\nWe regret to inform you that your transaction of ₹${amount} to account ${toAccount} has failed. Please try again later.\n\nBest regards,\nThe Backend Ledger Team`
    const html = `<p>Hello ${name},</p><p>We regret to inform you that your transaction of ₹${amount} to account ${toAccount} has failed. Please try again later.</p><p>Best regards,<br>The Backend Ledger Team</p>`
    await sendEmail(userEmail, subject, text, html)
}

async function sendReversalEmail(userEmail, name, amount, toAccount) {
    const subject = "Transaction Reversed"
    const text = `Hello ${name},\n\nA transaction of ₹${amount} to account ${toAccount} was reversed.\n\nBest regards,\nThe Backend Ledger Team`
    const html = `<p>Hello ${name},</p><p>A transaction of ₹${amount} to account ${toAccount} was reversed.</p><p>Best regards,<br>The Backend Ledger Team</p>`
    await sendEmail(userEmail, subject, text, html)
}

async function sendAccountStatusEmail(userEmail, name, accountId, status) {
    const subject = "Account Status Changed"
    const text = `Hello ${name},\n\nAccount ${accountId} status changed to ${status}.\n\nBest regards,\nThe Backend Ledger Team`
    const html = `<p>Hello ${name},</p><p>Account ${accountId} status changed to ${status}.</p><p>Best regards,<br>The Backend Ledger Team</p>`
    await sendEmail(userEmail, subject, text, html)
}

module.exports = { sendRegistrationEmail, sendTransactionEmail, sendTransactionFailureEmail, sendReversalEmail, sendAccountStatusEmail }
