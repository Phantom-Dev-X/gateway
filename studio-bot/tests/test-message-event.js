import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'

const sentMessages = []

const socket = {
    ev: new EventEmitter(),

    async sendMessage(chatId, content) {
        sentMessages.push({ chatId, content })
    },
}

const session = {
    status: 'ready',
}

attachSessionEvents(socket, session)

const message = {
    key: {
        remoteJid: '1234567890@s.whatsapp.net',
        fromMe: false,
    },
    message: {
        conversation: 'Hello bot!',
    },
}

// Pretend Baileys received a new message.
socket.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [message],
})

assert.equal(sentMessages.length, 1)
assert.equal(sentMessages[0].content.text, 'Hey! I received your message.')

console.log('Message event test passed! ✅')