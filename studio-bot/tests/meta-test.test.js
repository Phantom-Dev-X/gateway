import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'
import { parseMetaTestCommand, META_TEST_JID, META_TEST_NUMBER, META_REAL_JID } from '../src/messages/metaTest.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const owner = text => ({ key: { id: 'owner', remoteJid: '15551234567@s.whatsapp.net', fromMe: true }, message: { conversation: text } })

test('commands choose the requested exact JID and require a prompt', () => {
    assert.deepEqual(parseMetaTestCommand('.sendmetareal hello'), { destination: META_REAL_JID, prompt: 'hello' })
    assert.deepEqual(parseMetaTestCommand('.sendmetajid hello'), { destination: META_TEST_JID, prompt: 'hello' })
    assert.deepEqual(parseMetaTestCommand('.sendmetanum hello'), { destination: META_TEST_NUMBER, prompt: 'hello' })
    assert.deepEqual(parseMetaTestCommand('.sendmetanum'), { destination: META_TEST_NUMBER, prompt: 'Hello from Studio Bot' })
    assert.ok(parseMetaTestCommand('.sendmetanum ' + 'x'.repeat(8001)).error)
})

test('simulated event: send number then forward only possible Meta AI replies, cancel and test JID', async () => {
    const sends = []
    const socket = { ev: new EventEmitter(), sendMessage: async (...args) => { sends.push(args) } }
    const session = { auth: { saveCreds: async () => {} } }
    attachSessionEvents(socket, session)
    const emit = msg => socket.ev.emit('messages.upsert', { type: 'notify', messages: [msg] })
    const stranger = owner('.sendmetanum hello'); stranger.key.fromMe = false
    emit(stranger); await tick(); assert.equal(sends.length, 0)
    emit(owner('.sendmetanum hello Meta')); await tick()
    assert.equal(sends[0][0], META_TEST_NUMBER)
    assert.deepEqual(sends[0][1], { text: 'hello Meta' })
    assert.match(sends[1][1].text, /not confirmed/)
    emit({ key: { id: 'other', remoteJid: '19999999999@s.whatsapp.net', fromMe: false }, message: { conversation: 'private other message' } }); await tick()
    assert.equal(sends.length, 2)
    const reply = { key: { id: 'meta1', remoteJid: META_TEST_NUMBER, fromMe: false }, message: { conversation: 'Hello from Meta' } }
    emit(reply); await tick()
    assert.equal(sends[2][0], '15551234567@s.whatsapp.net')
    assert.match(sends[2][1].text, /Possible Meta AI reply.*\n\nHello from Meta/s)
    emit(reply); await tick(); assert.equal(sends.length, 3)
    socket.ev.emit('messages.update', [{ key: reply.key, update: { message: { protocolMessage: { editedMessage: { conversation: 'Hello, updated' } } } } }]); await tick()
    assert.match(sends[3][1].text, /Hello, updated/)
    emit(owner('.metacancel')); await tick()
    emit(owner('.sendmetajid hello again')); await tick()
    assert.equal(sends[5][0], META_TEST_JID)
    emit(owner('.metacancel')); await tick()
})


test('real Meta test sends to observed bot address, forwards possible reply, never executes commands in bot chat', async () => {
    const sends = []
    const socket = { ev: new EventEmitter(), sendMessage: async (...args) => { sends.push(args) } }
    attachSessionEvents(socket, { auth: { saveCreds: async () => {} } })
    const emit = message => socket.ev.emit('messages.upsert', { type: 'notify', messages: [message] })
    emit(owner('.sendmetareal hello')); await tick()
    assert.equal(sends[0][0], META_REAL_JID)
    assert.match(sends[1][1].text, /delivery is not confirmed/i)
    emit({ key: { fromMe: true, remoteJid: META_REAL_JID, id: 'my-prompt' }, message: { conversation: '.msg 15550001111 private' } }); await tick()
    assert.equal(sends.length, 2, 'own commands in the bot chat must not be executed')
    emit({ key: { fromMe: false, remoteJid: META_REAL_JID, id: 'reply' }, message: { conversation: 'simulated reply' } }); await tick()
    assert.equal(sends[2][0], '15551234567@s.whatsapp.net')
    assert.match(sends[2][1].text, /Possible Meta AI reply.*simulated reply/s)
    emit(owner('.metacancel')); await tick()
})
