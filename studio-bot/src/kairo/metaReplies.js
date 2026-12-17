// Correlate the observed WhatsApp Meta AI stream before exposing any reply to
// Kairo. This module does not send messages, execute tools, or log chat data.
export const META_AI_JID = '867051314767696@bot'

/** Extract the latest text from a decoded Baileys message or edited message. */
export function metaReplyText(message) {
    let content = message
    for (let i = 0; content && i < 6; i++) {
        const text = content.conversation ?? content.extendedTextMessage?.text
        if (typeof text === 'string' && text.trim()) return text
        content = content.protocolMessage?.editedMessage ?? content.editedMessage?.message ??
            content.ephemeralMessage?.message ?? content.viewOnceMessage?.message
    }
    return undefined
}

function child(node, tag) {
    return Array.isArray(node?.content) ? node.content.find(c => c?.tag === tag) : undefined
}

/**
 * Tracks one in-flight prompt in the shared Meta AI chat. `observeRaw` consumes
 * metadata only; `observeMessage` must receive Baileys' successfully decoded
 * event. A raw `last` alone is never enough to complete a request.
 *
 * This implements the first/inner/last shape observed on the user's account.
 * It deliberately does not guess how to finish unsupported or missing streams.
 */
export class MetaReplyTracker {
    constructor({ timeoutMs = 120_000 } = {}) {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid reply timeout')
        this.timeoutMs = timeoutMs
        this.active = null
    }

    begin(promptId) {
        if (this.active) throw new Error('Another Meta AI request is already pending')
        if (typeof promptId !== 'string' || !promptId) throw new Error('A prompt message ID is required')
        let resolve, reject
        const result = new Promise((yes, no) => { resolve = yes; reject = no })
        const active = { promptId, rootId: null, events: new Map(), resolve, reject, timer: null }
        active.timer = setTimeout(() => {
            if (this.active !== active) return
            this.finish(active, new Error('Meta AI reply did not complete before the timeout'))
        }, this.timeoutMs)
        active.timer.unref?.()
        this.active = active
        return result
    }

    // A Meta reply's meta.target_id is the prompt being answered; bot.edit tells
    // us the stream phase and bot.edit_target_id identifies its original reply.
    observeRaw(node) {
        const active = this.active
        if (!active || node?.attrs?.from !== META_AI_JID || typeof node.attrs.id !== 'string') return
        const meta = child(node, 'meta')?.attrs
        const bot = child(node, 'bot')?.attrs
        if (meta?.target_id !== active.promptId || !bot) return
        const id = node.attrs.id
        const phase = bot.edit
        if (phase === 'first') {
            // Never replace a stream root with a different response mid-request.
            if (active.rootId && active.rootId !== id) return
            active.rootId = id
        } else if (phase === 'inner' || phase === 'last') {
            if (!active.rootId || bot.edit_target_id !== active.rootId) return
        } else {
            return // Unknown format: wait rather than guess or forward partial content.
        }
        active.events.set(id, phase)
    }

    observeMessage(message) {
        const active = this.active
        if (!active || message?.key?.fromMe !== false || message.key.remoteJid !== META_AI_JID) return
        const id = message.key.id
        if (!id || active.events.get(id) !== 'last') return
        const text = metaReplyText(message.message)
        if (!text) return // Last metadata alone or a failed decrypt is not a reply.
        this.finish(active, null, text)
    }

    cancel(reason = 'Meta AI request cancelled') {
        if (this.active) this.finish(this.active, new Error(reason))
    }

    finish(active, error, text) {
        if (this.active !== active) return
        clearTimeout(active.timer)
        this.active = null
        active.events.clear()
        if (error) active.reject(error)
        else active.resolve(text)
    }
}
