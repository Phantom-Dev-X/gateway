import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MetaTransport } from '../src/kairo/metaTransport.js'
import { META_AI_JID } from '../src/kairo/metaReplies.js'
import { createKairoBridge } from '../src/kairo/bridge.js'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'
import { startMetaTest, cancelMetaTest } from '../src/messages/metaTest.js'

const token = 'A'.repeat(43)
const tick = () => new Promise(resolve => setImmediate(resolve))
const makeSocket = () => ({ ws: new EventEmitter(), ev: new EventEmitter(), sent: [], async sendMessage(...args) { this.sent.push(args) } })
const stanza = (id, phase, prompt, root = '') => ({ tag: 'message', attrs: { from: META_AI_JID, id }, content: [
    { tag: 'bot', attrs: { edit: phase, edit_target_id: root } },
    { tag: 'meta', attrs: { target_id: prompt } },
    { tag: 'enc', attrs: { type: 'msmsg' } },
] })
const decoded = (id, text, edit = false) => ({ key: { id, remoteJid: META_AI_JID, fromMe: false }, message: edit
    ? { protocolMessage: { editedMessage: { extendedTextMessage: { text } } } }
    : { extendedTextMessage: { text } } })
const emit = (socket, id, phase, prompt, text, root = '') => {
    socket.ws.emit('CB:message', stanza(id, phase, prompt, root))
    socket.ev.emit('messages.upsert', { type: 'notify', messages: [decoded(id, text, phase !== 'first')] })
}
async function withHttp(metaTransport, session, fn) {
    const server = createKairoBridge({ token, metaTransport, getSessionStatus: () => session.status })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try { await fn(`http://127.0.0.1:${server.address().port}`) }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
}
const post = (base, body, headers = {}, signal) => fetch(base + '/v1/meta/reply', {
    method: 'POST', signal, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
})

test('HTTP → WhatsApp send → correlated final decoded reply, once, without forwarding partials', async () => {
    const socket = makeSocket(), sends = []
    const transport = new MetaTransport({ makeId: () => '3EB0AAAAAAAAAAAAAAAAAA', send: async (...args) => { sends.push(args) } })
    const session = { status: 'connected', metaTransport: transport, auth: { saveCreds: async () => {} } }
    attachSessionEvents(socket, session)
    // A manual listening window must not forward the bridge's own Meta replies.
    await startMetaTest(socket, 'self@lid', { destination: META_AI_JID, prompt: 'manual' })
    const before = socket.sent.length
    try {
        await withHttp(transport, session, async base => {
            const status = await fetch(base + '/v1/status', { headers: { authorization: `Bearer ${token}` } }).then(r => r.json())
            assert.equal(status.metaAiTransport, 'ready')
            const pending = post(base, { message: 'private prompt' })
            while (!sends.length) await tick()
            assert.equal(sends.length, 1)
            assert.equal(sends[0][1], META_AI_JID)
            assert.equal(sends[0][2], 'private prompt')
            const promptId = sends[0][3].messageId
            emit(socket, 'FIRST', 'first', promptId, 'partial')
            emit(socket, 'INNER', 'inner', promptId, 'partial reply', 'FIRST')
            emit(socket, 'LAST', 'last', promptId, 'complete reply', 'FIRST')
            const response = await pending
            assert.equal(response.status, 200)
            assert.deepEqual(await response.json(), { status: 'completed', reply: 'complete reply' })
            emit(socket, 'LAST', 'last', promptId, 'complete reply', 'FIRST')
            await tick()
            assert.equal(socket.sent.length, before, 'bridge replies must not leak through manual forwarder')
        })
    } finally { cancelMetaTest(socket, 'self@lid'); transport.detach() }
})

test('unauthorized, browser origin, malformed or oversized input never reaches transport', async () => {
    const socket = makeSocket(); let sends = 0
    const transport = new MetaTransport({ send: async () => { sends++ } })
    const session = { status: 'connected' }; transport.attach(socket, session)
    await withHttp(transport, session, async base => {
        assert.equal((await post(base, { message: 'x' }, { authorization: 'Bearer wrong' })).status, 401)
        assert.equal((await post(base, { message: 'x' }, { origin: 'https://example.com' })).status, 403)
        assert.equal((await post(base, { message: 'x', to: 'other' })).status, 400)
        assert.equal((await post(base, { message: '' })).status, 400)
        assert.equal((await post(base, { message: 'a'.repeat(60001) })).status, 400)
        assert.equal(sends, 0)
    })
})

test('one active request, no accidental duplicate send, disconnect cancels and late reply is ignored', async () => {
    const socket = makeSocket(); const sends = []
    const transport = new MetaTransport({ makeId: () => '3EB0BBBBBBBBBBBBBBBBBB', send: async (...args) => { sends.push(args) } })
    const session = { status: 'connected' }; transport.attach(socket, session)
    const one = transport.request('first')
    await tick()
    await assert.rejects(transport.request('second'), /already pending/)
    assert.equal(sends.length, 1)
    const failure = assert.rejects(one, /disconnected/)
    socket.ev.emit('connection.update', { connection: 'close' })
    await failure
    emit(socket, 'FIRST', 'first', sends[0][3].messageId, 'late')
    emit(socket, 'LAST', 'last', sends[0][3].messageId, 'late', 'FIRST')
    assert.equal(transport.tracker.active, null)
    session.status = 'disconnected'
    await assert.rejects(transport.request('third'), /not connected/)
    transport.detach()
})

test('timeout and client cancellation do not return a partial response or auto-retry', async () => {
    const socket = makeSocket(); let sends = 0
    const transport = new MetaTransport({ timeoutMs: 30, send: async () => { sends++ } })
    const session = { status: 'connected' }; transport.attach(socket, session)
    const timer = setTimeout(() => {}, 100)
    try {
        await assert.rejects(transport.request('request'), /timeout/)
        assert.equal(sends, 1)
        const controller = new AbortController()
        const request = transport.request('next', { signal: controller.signal })
        const checked = assert.rejects(request, /cancelled/)
        controller.abort()
        await checked
        assert.ok(sends <= 2)
    } finally { clearTimeout(timer); transport.detach() }
})

test('reconnect moves listeners to the new socket and does not accept old-session events', async () => {
    const old = makeSocket(), fresh = makeSocket()
    const transport = new MetaTransport({ makeId: () => '3EB0CCCCCCCCCCCCCCCCCC', send: async () => {} })
    const session = { status: 'connected' }
    transport.attach(old, session)
    transport.attach(fresh, session)
    const pending = transport.request('hello')
    emit(old, 'OLD_FIRST', 'first', '3EB0CCCCCCCCCCCCCCCCCC', 'unrelated')
    emit(old, 'OLD_LAST', 'last', '3EB0CCCCCCCCCCCCCCCCCC', 'unrelated', 'OLD_FIRST')
    emit(fresh, 'FIRST', 'first', '3EB0CCCCCCCCCCCCCCCCCC', 'partial')
    emit(fresh, 'LAST', 'last', '3EB0CCCCCCCCCCCCCCCCCC', 'fresh final', 'FIRST')
    assert.equal(await pending, 'fresh final')
    transport.detach()
})

test('client disconnect cancels pending HTTP request without retrying', async () => {
    const socket = makeSocket(); let sends = 0
    const transport = new MetaTransport({ send: async () => { sends++ } })
    const session = { status: 'connected' }; transport.attach(socket, session)
    await withHttp(transport, session, async base => {
        const controller = new AbortController()
        const response = post(base, { message: 'hello' }, {}, controller.signal)
        const checked = assert.rejects(response, /abort/i)
        const deadline = Date.now() + 1000
        while (!sends && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
        assert.equal(sends, 1)
        controller.abort(); await checked
        const until = Date.now() + 1000
        while (transport.busy && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5))
        assert.equal(transport.busy, false)
        assert.equal(sends, 1)
    })
})
