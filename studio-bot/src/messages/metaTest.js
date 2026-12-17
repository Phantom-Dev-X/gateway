import { sendDirectText } from './directMessage.js'

export const META_TEST_JID = '11111111111@bot'
export const META_TEST_NUMBER = '13135550002@s.whatsapp.net'
// Observed as the recipient of the owner's real Meta AI chat.
export const META_REAL_JID = '867051314767696@bot'
const KNOWN_META_SENDERS = new Set([META_TEST_JID, META_TEST_NUMBER, '13135550002@c.us', '867051314767696@bot'])
const BOT_MARKER = '\u200B\u2060\u200C\u200D\u2063'
const TEST_WINDOW_MS = 120_000
// State belongs to this process/session, not to a remote user-supplied event.
let active

export function parseMetaTestCommand(text) {
    const match = /^\.(sendmetajid|sendmetanum|sendmetareal)(?:\s+([\s\S]*))?$/i.exec(text)
    if (!match) return null
    const prompt = (match[2] ?? '').trim() || 'Hello from Studio Bot'
    if (prompt.length > 8000) return { error: `Use a message of at most 8000 characters.` }
    const command = match[1].toLowerCase()
    const destination = command === 'sendmetareal' ? META_REAL_JID : command === 'sendmetajid' ? META_TEST_JID : META_TEST_NUMBER
    return { destination, prompt }
}

export async function startMetaTest(socket, chatId, test) {
    if (active && active.expiresAt > Date.now()) return 'A Meta AI test is already listening. Wait two minutes before trying another one.'
    active = { chatId, socket, destination: test.destination, expiresAt: Date.now() + TEST_WINDOW_MS, seen: new Set() }
    try {
        await sendDirectText(socket, test.destination, test.prompt)
        return 'Send request completed. Listening for possible Meta AI replies for two minutes; delivery is not confirmed.'
    } catch {
        active = undefined
        return 'Send request failed or is unconfirmed. Check WhatsApp before retrying.'
    }
}

export function cancelMetaTest(socket, chatId) {
    if (!active || active.socket !== socket || active.chatId !== chatId || active.expiresAt <= Date.now()) {
        return 'No active Meta AI test in this chat.'
    }
    active = undefined
    return 'Meta AI test stopped. A late reply may still arrive in the Meta AI chat.'
}

function unwrapText(content) {
    let c = content
    for (let i = 0; c && i < 6; i++) {
        const value = c.conversation ?? c.extendedTextMessage?.text
        if (typeof value === 'string' && value.trim()) return value
        c = c.protocolMessage?.editedMessage ?? c.editedMessage?.message ?? c.ephemeralMessage?.message ?? c.viewOnceMessage?.message
    }
}

export async function forwardMetaTestReply(socket, message) {
    if (!active || active.expiresAt <= Date.now()) { active = undefined; return false }
    if (active.socket !== socket || message.key?.fromMe !== false) return false
    const source = message.key?.remoteJid
    if (!KNOWN_META_SENDERS.has(source)) return false
    const text = unwrapText(message.message)
    if (!text) return false
    // An edited message can legitimately reuse its ID with different text.
    const fingerprint = `${message.key?.id ?? ''}\u0000${text}`
    if (active.seen.has(fingerprint)) return false
    if (active.seen.size >= 100) return false
    active.seen.add(fingerprint)
    const target = active.chatId
    // This is a possible reply, not proof that it answers the test: WhatsApp may
    // emit an unrelated message in the same chat. Never run it as a command.
    await socket.sendMessage(target, { text: `${BOT_MARKER}Possible Meta AI reply (not verified as the test response):\n\n${text}` })
    return true
}
