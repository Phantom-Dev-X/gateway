import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { handleMessage } from '../src/messages/messageHandler.js'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'
import { parseDirectMessageCommand } from '../src/messages/directMessage.js'

const own = text => ({ key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: true, id: 'owner-command-1' }, message: { conversation: text } })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('parses numbers and bot JIDs and preserves message text', () => {
    assert.deepEqual(parseDirectMessageCommand('.msg +15551234567 hello\nworld'), { jid: '15551234567@s.whatsapp.net', text: 'hello\nworld' })
    assert.deepEqual(parseDirectMessageCommand('.msg 867051314767696@bot hello'), { jid: '867051314767696@bot', text: 'hello' })
    assert.equal(parseDirectMessageCommand('.menu'), null)
    for (const bad of ['.msg', '.msg 123 hello', '.msg 123@g.us hi', '.msg 15551234567 ', '.msg 15551234567 ' + 'a'.repeat(16001)]) {
        assert.ok(parseDirectMessageCommand(bad).error)
    }
})

test('real message event routes an owner command once to the requested number', async () => {
    const sends = []
    const socket = { ev: new EventEmitter(), sendMessage: async (...args) => { sends.push(args); return { key: { id: args[2]?.messageId } } } }
    const session = { auth: { saveCreds: async () => {} } }
    attachSessionEvents(socket, session)
    socket.ev.emit('messages.upsert', { type: 'notify', messages: [own('.msg 15557654321 Hello from Studio Bot')] })
    await tick()
    assert.equal(sends.length, 2)
    assert.equal(sends[0][0], '15557654321@s.whatsapp.net')
    assert.deepEqual(sends[0][1], { text: 'Hello from Studio Bot' })
    assert.match(sends[0][2].messageId, /^3EB0[A-F0-9]{18}$/)
    assert.match(sends[1][1].text, /Delivery and replies are not guaranteed/)
})

test('other people cannot trigger a send; an emitted send echo cannot run a command', async () => {
    const sends = []
    const socket = { sendMessage: async (...args) => { sends.push(args) } }
    const stranger = own('.msg 15557654321 hello')
    stranger.key.fromMe = false
    await handleMessage(socket, stranger, Date.now())
    assert.equal(sends.length, 0)
    await handleMessage(socket, own('.msg 15557654321 .msg 15559876543 surprise'), Date.now())
    assert.equal(sends.length, 2)
    const echo = own('.msg 15559876543 surprise')
    echo.key.id = sends[0][2].messageId
    await handleMessage(socket, echo, Date.now())
    assert.equal(sends.length, 2)
})

test('bad input and failure never report a successful delivery', async () => {
    const sends = []
    const socket = { sendMessage: async (...args) => { sends.push(args); if (args[0].startsWith('155576')) throw new Error('failed') } }
    await handleMessage(socket, own('.msg invalid hi'), Date.now())
    assert.equal(sends.length, 1)
    assert.match(sends[0][1].text, /Invalid number/)
    sends.length = 0
    await handleMessage(socket, own('.msg 15557654321 hello'), Date.now())
    assert.equal(sends.length, 2)
    assert.match(sends[1][1].text, /Delivery is unconfirmed/)
})
