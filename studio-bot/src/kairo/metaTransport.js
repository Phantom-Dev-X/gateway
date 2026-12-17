import { MetaReplyTracker, META_AI_JID } from './metaReplies.js'
import { newDirectMessageId, sendDirectText } from '../messages/directMessage.js'

// One shared WhatsApp chat: serialize model requests rather than interleave them.
// A request is not retried automatically; even a rejected send may have landed.
const OWNED_EVENT_TTL_MS = 5 * 60_000

export class MetaTransport {
    constructor({ timeoutMs = 120_000, send = sendDirectText, makeId = newDirectMessageId, now = Date.now } = {}) {
        this.tracker = new MetaReplyTracker({ timeoutMs })
        this.send = send
        this.makeId = makeId
        this.now = now
        this.socket = null
        this.session = null
        this.listeners = null
        this.owned = new Map()
        this.busy = false
    }

    attach(socket, session) {
        this.detach('WhatsApp session changed before Meta AI completed')
        this.socket = socket
        this.session = session
        const raw = node => {
            if (this.socket !== socket) return
            this.prune()
            const target = Array.isArray(node?.content) ? node.content.find(c => c?.tag === 'meta')?.attrs?.target_id : undefined
            if (node?.attrs?.from === META_AI_JID && target && target === this.tracker.active?.promptId && node.attrs.id) {
                this.owned.set(node.attrs.id, this.now() + OWNED_EVENT_TTL_MS)
            }
            this.tracker.observeRaw(node)
        }
        const upsert = ({ type, messages }) => {
            if (this.socket !== socket || type !== 'notify' || !Array.isArray(messages)) return
            for (const message of messages) this.tracker.observeMessage(message)
        }
        const update = updates => {
            if (this.socket !== socket || !Array.isArray(updates)) return
            for (const item of updates) if (item?.key && item.update?.message) this.tracker.observeMessage({ key: item.key, message: item.update.message })
        }
        const connection = ({ connection }) => {
            if (this.socket === socket && connection === 'close') this.tracker.cancel('WhatsApp disconnected before Meta AI completed')
        }
        socket.ws?.on('CB:message', raw)
        socket.ev.on('messages.upsert', upsert)
        socket.ev.on('messages.update', update)
        socket.ev.on('connection.update', connection)
        this.listeners = { socket, raw, upsert, update, connection }
    }

    detach(reason = 'Meta AI transport stopped') {
        this.tracker.cancel(reason)
        const l = this.listeners
        if (l) {
            l.socket.ws?.off('CB:message', l.raw)
            l.socket.ev.off('messages.upsert', l.upsert)
            l.socket.ev.off('messages.update', l.update)
            l.socket.ev.off('connection.update', l.connection)
        }
        this.listeners = null
        this.socket = null
        this.session = null
    }

    prune() {
        const time = this.now()
        for (const [id, expiry] of this.owned) if (expiry <= time) this.owned.delete(id)
    }

    // Suppress these replies from the older manual test forwarder, even when a
    // manual listening window overlaps and after the tracker has completed.
    ownsMessage(message) {
        this.prune()
        return message?.key?.fromMe === false && message.key.remoteJid === META_AI_JID && this.owned.has(message.key.id)
    }

    async request(message, { signal } = {}) {
        if (this.busy) throw new Error('Another Meta AI request is already pending')
        if (!this.socket || !this.socket.ws?.on || this.session?.status !== 'connected') throw new Error('WhatsApp is not connected')
        if (signal?.aborted) throw new Error('Meta AI request cancelled')
        if (typeof message !== 'string' || !message.trim()) throw new Error('Message must not be empty')
        const socket = this.socket
        const id = this.makeId()
        const response = this.tracker.begin(id)
        this.busy = true
        const abort = () => this.tracker.cancel('Meta AI request cancelled')
        signal?.addEventListener('abort', abort, { once: true })
        try {
            // Register the tracker before the send, so even a very fast reply
            // cannot race past it. Promise.all also observes send/timeout errors.
            const [, text] = await Promise.all([
                Promise.resolve().then(() => {
                    if (signal?.aborted) throw new Error('Meta AI request cancelled')
                    return this.send(socket, META_AI_JID, message, { messageId: id })
                }),
                response,
            ])
            return text
        } finally {
            this.tracker.cancel('Meta AI request ended before a complete reply')
            signal?.removeEventListener('abort', abort)
            this.busy = false
        }
    }
}
