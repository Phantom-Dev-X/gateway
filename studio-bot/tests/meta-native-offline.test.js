import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const entry = realpathSync(require.resolve('@whiskeysockets/baileys'))
const clientUrl = new URL('./Socket/Client/index.js', pathToFileURL(entry)).href
const frames = []
class RecordingSocketClient extends EventEmitter {
    isOpen = true
    isClosed = false
    isClosing = false
    isConnecting = false
    connect() {}
    close() { this.isOpen = false; this.isClosed = true }
    send(data, cb) { frames.push(Uint8Array.from(data)); cb?.(); return true }
}
mock.module(clientUrl, { namedExports: { WebSocketClient: RecordingSocketClient } })
const baileys = await import('@whiskeysockets/baileys')
const { default: makeWASocket, DEFAULT_CONNECTION_CONFIG, initAuthCreds, encodeWAMessage, unpadRandomMax16, proto, decodeMessageNode } = baileys
const P = (await import('pino')).default
const BOT = '867051314767696@bot'
const ME_PN = '15550001111@s.whatsapp.net'
const ME_ID = '15550001111:4@s.whatsapp.net'
const ME_LID = '15550009999:4@lid'

async function withSocket(run) {
    const creds = initAuthCreds()
    creds.me = { id: ME_ID, lid: ME_LID, name: 'Test' }
    const data = new Map()
    const userDevicesCache = { get: key => data.get(key), set: (key, value) => data.set(key, value), del: key => data.delete(key) }
    await userDevicesCache.set('15550001111', [
        { user: '15550001111', server: 's.whatsapp.net', device: 0 },
        { user: '15550001111', server: 's.whatsapp.net', device: 4 }
    ])
    const encrypted = []
    const sock = makeWASocket({
        ...DEFAULT_CONNECTION_CONFIG,
        logger: P({ level: 'silent' }),
        auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
        userDevicesCache,
        defaultQueryTimeoutMs: 300,
        makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
            ...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
            validateSession: async () => ({ exists: true }),
            decryptMessage: async () => encodeWAMessage({ conversation: 'unused' }),
            encryptMessage: async ({ jid, data }) => {
                encrypted.push({ jid, data })
                return { type: 'msg', ciphertext: new Uint8Array([1, 2, 3]) }
            },
        }),
    })
    try {
        frames.length = 0
        await run(sock, encrypted)
    } finally {
        await new Promise(resolve => setTimeout(resolve, 50))
        await sock.end(undefined)
    }
}

test('linked-device Meta messages are attributed to bot, never own self chat', () => {
    const node = { tag: 'message', attrs: { from: ME_LID, recipient: BOT, id: 'A', t: '1', peer_recipient_pn: ME_ID } }
    const msg = decodeMessageNode(node, ME_ID, ME_LID).fullMessage
    assert.equal(msg.key.remoteJid, BOT)
    assert.equal(msg.key.fromMe, true)
    assert.equal(msg.key.remoteJidAlt, undefined)
    const other = decodeMessageNode({ ...node, attrs: { ...node.attrs, from: '15550003333@lid' } }, ME_ID, ME_LID).fullMessage
    assert.equal(other.key.remoteJid, '15550003333@lid')
    assert.equal(other.key.fromMe, false)
})

test('offline native Meta send encrypts for bot and stores secret and persona', async () => {
    await withSocket(async (sock, encrypted) => {
        const msg = { conversation: 'hi' }
        await sock.relayMessage(BOT, msg, { messageId: 'PROMPT_1' })
        assert.equal(msg.messageContextInfo.messageSecret.length, 32)
        assert.equal(msg.messageContextInfo.botMetadata.personaId, '867051314767696$760019659443059')
        const toBot = encrypted.find(x => x.jid === BOT)
        assert.ok(toBot, 'bot must be an encryption recipient')
        const decoded = proto.Message.decode(unpadRandomMax16(toBot.data))
        assert.equal(decoded.conversation, 'hi')
        assert.deepEqual(Buffer.from(decoded.messageContextInfo.messageSecret), Buffer.from(msg.messageContextInfo.messageSecret))
        const own = encrypted.find(x => x.jid === ME_PN)
        assert.ok(own, 'own phone should receive a device copy')
        const ownCopy = proto.Message.decode(unpadRandomMax16(own.data))
        assert.equal(ownCopy.deviceSentMessage.destinationJid, BOT)
    })
})

test('offline bot response decrypts using sent prompt secret and emits message', async () => {
    await withSocket(async sock => {
        const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i)
        await sock.relayMessage(BOT, {
            conversation: 'hi',
            messageContextInfo: { messageSecret: SECRET },
        }, { messageId: 'PROMPT_1' })
        const events = []
        sock.ev.on('messages.upsert', e => events.push(...e.messages))
        sock.ws.emit('CB:message', {
            tag: 'message', attrs: { id: 'RESPONSE_FIXTURE_1', from: BOT, t: '1700000000', type: 'text' },
            content: [
                { tag: 'meta', attrs: { target_id: 'PROMPT_1' } },
                { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: proto.MessageSecretMessage.encode({
                    version: 0,
                    encIv: Buffer.from('000102030405060708090a0b', 'hex'),
                    encPayload: Buffer.from('60b618fee5dc5d068259e089a357c3db42eb3841c3d969d4dd', 'hex'),
                }).finish() },
            ],
        })
        const deadline = Date.now() + 1500
        while (!events.length && Date.now() < deadline) {
            sock.ev.flush()
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.ok(events.length, 'decrypted bot reply must produce an event')
        assert.equal(events[0].key.remoteJid, BOT)
        assert.equal(events[0].message.conversation, 'test-ai')
    })
})

test('offline sender session query includes bot JID', async () => {
    await withSocket(async sock => {
        sock.signalRepository.validateSession = async jid => ({ exists: jid !== BOT })
        const pending = sock.assertSessions([BOT]).catch(error => error)
        await new Promise(resolve => setTimeout(resolve, 50))
        const sentNodes = await Promise.all(frames.map(async frame => {
            for (let offset = 0; offset + 3 <= frame.length; offset++) {
                const length = (frame[offset] << 16) | (frame[offset + 1] << 8) | frame[offset + 2]
                if (length === frame.length - offset - 3) return baileys.decodeBinaryNode(Buffer.from(frame.subarray(offset + 3)))
            }
        }))
        const query = sentNodes.find(node => node?.tag === 'iq' && node.attrs.xmlns === 'encrypt')
        assert.ok(query, 'encryption session query sent')
        const users = baileys.getBinaryNodeChild(query, 'key').content.map(node => node.attrs.jid)
        assert.ok(users.includes(BOT), 'bot must be included in session query')
        await pending
    })
})

test('offline command sends to native bot and forwards an authenticated simulated reply', async () => {
    const { handleMessage } = await import('../src/messages/messageHandler.js')
    const { attachSessionEvents } = await import('../src/sessions/sessionEvents.js')
    const { nodeMessageSecretCrypto } = baileys
    assert.ok(nodeMessageSecretCrypto)
    await withSocket(async (sock, encrypted) => {
        const requests = []
        const originalSend = sock.sendMessage.bind(sock)
        sock.sendMessage = async (...args) => {
            requests.push(args)
            return args[0] === BOT ? originalSend(...args) : { key: { id: 'MOCK_OWNER_SEND' } }
        }
        attachSessionEvents(sock, { auth: { saveCreds: async () => {} } })
        await handleMessage(sock, { key: { fromMe: true, remoteJid: ME_PN, id: 'OWNER_COMMAND' }, message: { conversation: '.sendmetareal hello' } }, Date.now())
        const botRequest = requests.find(args => args[0] === BOT)
        assert.ok(botRequest)
        const promptId = botRequest[2].messageId
        const encoded = encrypted.find(x => x.jid === BOT)
        const prompt = proto.Message.decode(unpadRandomMax16(encoded.data))
        const iv = Buffer.alloc(12, 42)
        const cipher = nodeMessageSecretCrypto.encryptBotMessage(
            proto.Message.encode({ conversation: 'simulated real reply' }).finish(),
            prompt.messageContextInfo.messageSecret, iv,
            { msgId: 'REPLY_ID', targetSender: '15550009999@lid', botJid: BOT }
        )
        sock.ws.emit('CB:message', {
            tag: 'message', attrs: { id: 'REPLY_ID', from: BOT, t: '1700000000', type: 'text' },
            content: [
                { tag: 'meta', attrs: { target_id: promptId } },
                { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: proto.MessageSecretMessage.encode({ version: 0, encIv: iv, encPayload: cipher }).finish() },
            ],
        })
        const deadline = Date.now() + 1500
        while (!requests.some(args => args[1]?.text?.includes('simulated real reply')) && Date.now() < deadline) {
            sock.ev.flush()
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        const forward = requests.find(args => args[1]?.text?.includes('simulated real reply'))
        assert.ok(forward, 'reply must be forwarded to the owner')
        assert.equal(forward[0], ME_PN)
        assert.match(forward[1].text, /not verified/)
        const { cancelMetaTest } = await import('../src/messages/metaTest.js')
        cancelMetaTest(sock, ME_PN)
    })
})

test('reply tracker consumes decoded first/inner/last from real offline Baileys socket once', async () => {
    const { MetaReplyTracker } = await import('../src/kairo/metaReplies.js')
    await withSocket(async sock => {
        const tracker = new MetaReplyTracker({ timeoutMs: 1500 })
        const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i)
        const outcome = tracker.begin('PROMPT_ABC')
        sock.ws.on('CB:message', node => tracker.observeRaw(node))
        sock.ev.on('messages.upsert', ({ messages }) => messages.forEach(msg => tracker.observeMessage(msg)))
        await sock.relayMessage(BOT, { conversation: 'hello', messageContextInfo: { messageSecret: SECRET } }, { messageId: 'PROMPT_ABC' })
        const makeReply = (id, edit, text) => {
            const message = edit === 'first'
                ? { extendedTextMessage: { text } }
                : { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, editedMessage: { extendedTextMessage: { text } } } }
            const iv = Buffer.alloc(12, edit === 'first' ? 1 : edit === 'inner' ? 2 : 3)
            const payload = baileys.nodeMessageSecretCrypto.encryptBotMessage(
                proto.Message.encode(message).finish(), SECRET, iv,
                { msgId: 'REPLY_FIRST', targetSender: '15550009999@lid', botJid: BOT }
            )
            return {
                tag: 'message', attrs: { id, from: BOT, t: '1700000000', type: 'text' },
                content: [
                    { tag: 'bot', attrs: { edit, edit_target_id: edit === 'first' ? '' : 'REPLY_FIRST' } },
                    { tag: 'meta', attrs: { target_id: 'PROMPT_ABC' } },
                    { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: proto.MessageSecretMessage.encode({ version: 0, encIv: iv, encPayload: payload }).finish() },
                ],
            }
        }
        sock.ws.emit('CB:message', makeReply('REPLY_FIRST', 'first', '{"answer":'))
        sock.ws.emit('CB:message', makeReply('REPLY_INNER', 'inner', '{"answer":"he'))
        sock.ws.emit('CB:message', makeReply('REPLY_LAST', 'last', '{"answer":"hello"}'))
        const flusher = setInterval(() => sock.ev.flush(), 10)
        try {
            assert.equal(await outcome, '{"answer":"hello"}')
        } finally { clearInterval(flusher) }
    })
})

test('local bridge round trip through real Baileys socket and synthetic encrypted Meta stream', async () => {
    const { MetaTransport } = await import('../src/kairo/metaTransport.js')
    const { createKairoBridge } = await import('../src/kairo/bridge.js')
    const { attachSessionEvents } = await import('../src/sessions/sessionEvents.js')
    await withSocket(async (sock, encrypted) => {
        const sends = []
        const originalSend = sock.sendMessage.bind(sock)
        sock.sendMessage = async (...args) => { sends.push(args); return originalSend(...args) }
        const transport = new MetaTransport()
        const session = { status: 'connected', metaTransport: transport, auth: { saveCreds: async () => {} } }
        attachSessionEvents(sock, session)
        const token = 'B'.repeat(43)
        const server = createKairoBridge({ token, metaTransport: transport, getSessionStatus: () => session.status })
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
        const flusher = setInterval(() => sock.ev.flush(), 10)
        try {
            const response = fetch(`http://127.0.0.1:${server.address().port}/v1/meta/reply`, {
                method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Give JSON' }),
            })
            const deadline = Date.now() + 1500
            while ((!sends.length || !encrypted.some(x => x.jid === BOT)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
            assert.ok(sends.length && encrypted.some(x => x.jid === BOT), 'bridge should send via real socket')
            const promptId = sends[0][2].messageId
            const prompt = proto.Message.decode(unpadRandomMax16(encrypted.find(x => x.jid === BOT).data))
            const secret = prompt.messageContextInfo.messageSecret
            const reply = (id, edit, text) => {
                const message = edit === 'first' ? { extendedTextMessage: { text } }
                    : { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT, editedMessage: { extendedTextMessage: { text } } } }
                const iv = Buffer.alloc(12, edit === 'first' ? 1 : edit === 'inner' ? 2 : 3)
                const cipher = baileys.nodeMessageSecretCrypto.encryptBotMessage(proto.Message.encode(message).finish(), secret, iv,
                    { msgId: 'BRIDGE_REPLY_FIRST', targetSender: '15550009999@lid', botJid: BOT })
                return { tag: 'message', attrs: { id, from: BOT, t: '1700000000', type: 'text' }, content: [
                    { tag: 'bot', attrs: { edit, edit_target_id: edit === 'first' ? '' : 'BRIDGE_REPLY_FIRST' } },
                    { tag: 'meta', attrs: { target_id: promptId } },
                    { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: proto.MessageSecretMessage.encode({ version: 0, encIv: iv, encPayload: cipher }).finish() },
                ] }
            }
            sock.ws.emit('CB:message', reply('BRIDGE_REPLY_FIRST', 'first', '{"value":'))
            sock.ws.emit('CB:message', reply('BRIDGE_REPLY_INNER', 'inner', '{"value":"te'))
            sock.ws.emit('CB:message', reply('BRIDGE_REPLY_LAST', 'last', '{"value":"test"}'))
            const res = await response
            assert.equal(res.status, 200)
            assert.deepEqual(await res.json(), { status: 'completed', reply: '{"value":"test"}' })
        } finally {
            clearInterval(flusher)
            server.closeAllConnections()
            await new Promise(resolve => server.close(resolve))
        }
    })
})
