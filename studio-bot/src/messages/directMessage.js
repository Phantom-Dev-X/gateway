import { randomBytes } from 'node:crypto'

// Mark messages before sending, because the socket may emit our own send before
// its send promise resolves. This avoids executing text we just sent as a command.
const sentMessageIds = new Map()
const ECHO_RETENTION_MS = 10 * 60 * 1000
const MAX_TRACKED_SENDS = 1000

export function isOwnCommandSendEcho(message) {
    if (!message.key?.fromMe || !message.key?.id) return false
    const now = Date.now()
    for (const [id, expiresAt] of sentMessageIds) {
        if (expiresAt <= now) sentMessageIds.delete(id)
    }
    return sentMessageIds.has(message.key.id)
}

export function parseDirectMessageCommand(text) {
    if (!/^\.msg(?:\s|$)/i.test(text)) return null
    const match = /^\.msg\s+(\S+)\s+([\s\S]+)$/i.exec(text)
    if (!match || !match[2].trim() || match[2].length > 16000) {
        return { error: 'Usage: .msg <number or JID> <message>' }
    }
    const recipient = match[1]
    let jid
    if (/^\+?[1-9][0-9]{7,14}$/.test(recipient)) {
        jid = `${recipient.replace(/^\+/, '')}@s.whatsapp.net`
    } else if (/^[1-9][0-9]{7,14}@s\.whatsapp\.net$/.test(recipient) ||
               /^[0-9]{5,20}@(bot|lid)$/.test(recipient)) {
        jid = recipient
    } else {
        return { error: 'Invalid number or JID. Use an international number, @lid, or @bot JID.' }
    }
    return { jid, text: match[2] }
}

// Shared callable operation for a future trusted Kairo integration. It does not
// synthesize messages.upsert events or make decisions about remote authorization.
export function newDirectMessageId() {
    return '3EB0' + randomBytes(9).toString('hex').toUpperCase()
}

export async function sendDirectText(socket, jid, text, { messageId = newDirectMessageId() } = {}) {
    const id = messageId
    if (typeof id !== 'string' || !/^3EB0[0-9A-F]{18}$/.test(id)) throw new Error('Invalid message ID')
    const now = Date.now()
    for (const [key, expiry] of sentMessageIds) if (expiry <= now) sentMessageIds.delete(key)
    if (sentMessageIds.has(id)) throw new Error('Message ID already used')
    if (sentMessageIds.size >= MAX_TRACKED_SENDS) throw new Error('Too many recent sends to safely track')
    sentMessageIds.set(id, now + ECHO_RETENTION_MS)
    try {
        return await socket.sendMessage(jid, { text }, { messageId: id })
    } catch (error) {
        // Keep the ID: a failed/ambiguous send may still surface as an event.
        throw error
    }
}
