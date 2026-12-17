import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startTerminalBot } from '../src/cli/terminalBot.js'
import { getSession, removeSession } from '../src/sessions/sessionManager.js'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('terminal prompts for number, prints pairing code, and runs commands through real message events', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-terminal-test-'))
    const logs = []
    const sends = []
    const pairRequests = []
    let asked = 0
    const auth = { state: { creds: { registered: false }, keys: {} }, saveCreds: async () => {} }
    const socket = {
        ev: new EventEmitter(),
        requestPairingCode: async phone => { pairRequests.push(phone); return '12345678' },
        sendMessage: async (...args) => { sends.push(args) },
    }
    try {
        const session = await startTerminalBot({
            authDir: dir,
            makeAuthState: async () => auth,
            askPhone: async () => { asked++; return '15551234567' },
            createSocket: () => socket,
            sessionId: 'termux-test-new',
            log: text => logs.push(text),
        })
        assert.equal(asked, 1)
        assert.equal(getSession('termux-test-new'), session)
        socket.ev.emit('connection.update', { qr: 'simulated-qr' })
        await tick()
        assert.deepEqual(pairRequests, ['15551234567'])
        assert.ok(logs.some(text => text.includes('12345678')))
        assert.ok(logs.some(text => text.includes('Enter the code there')))
        socket.ev.emit('connection.update', { connection: 'open' })
        assert.equal(session.status, 'connected')
        socket.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { fromMe: true, id: 'cmd', remoteJid: '15551234567@s.whatsapp.net' }, message: { conversation: '.sendmetanum Hello' } }] })
        await tick()
        assert.equal(sends[0][0], '13135550002@s.whatsapp.net')
        assert.equal(sends[0][1].text, 'Hello')
        socket.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { fromMe: false, id: 'answer', remoteJid: '13135550002@s.whatsapp.net' }, message: { conversation: 'Simulated Meta reply' } }] })
        await tick()
        assert.ok(sends.some(args => args[1].text.includes('Simulated Meta reply')))
        socket.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { fromMe: true, id: 'cancel', remoteJid: '15551234567@s.whatsapp.net' }, message: { conversation: '.metacancel' } }] })
        await tick()
    } finally {
        removeSession('termux-test-new')
        await rm(dir, { recursive: true, force: true })
    }
})

test('a saved linked session resumes without asking for a number or code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-terminal-test-'))
    const auth = { state: { creds: { registered: true }, keys: {} }, saveCreds: async () => {} }
    const socket = { ev: new EventEmitter(), requestPairingCode: async () => { throw new Error('Should not request pairing') } }
    try {
        const session = await startTerminalBot({
            authDir: dir,
            makeAuthState: async () => auth,
            askPhone: async () => { throw new Error('Should not prompt') },
            createSocket: () => socket,
            sessionId: 'termux-test-linked',
            log: () => {},
        })
        socket.ev.emit('connection.update', { qr: 'simulated-qr' })
        assert.equal(session.status, 'ready')
    } finally {
        removeSession('termux-test-linked')
        await rm(dir, { recursive: true, force: true })
    }
})

test('terminal errors do not start a session or use a database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-terminal-test-'))
    try {
        await assert.rejects(startTerminalBot({ authDir: dir, makeAuthState: async () => { throw new Error('auth error') }, sessionId: 'termux-test-failure', log: () => {} }), /auth error/)
        assert.equal(getSession('termux-test-failure'), undefined)
    } finally { await rm(dir, { recursive: true, force: true }) }
})

test('actual local auth files persist and resume without any database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-terminal-auth-'))
    const firstSocket = { ev: new EventEmitter() }
    const secondSocket = { ev: new EventEmitter() }
    try {
        const first = await startTerminalBot({
            authDir: dir,
            askPhone: async () => '15551234567',
            createSocket: () => firstSocket,
            sessionId: 'termux-test-persist',
            log: () => {},
        })
        // Simulate WhatsApp registering the local session and emitting an update.
        first.auth.state.creds.registered = true
        firstSocket.ev.emit('creds.update')
        await first.events.waitForCredentialSaves()
        removeSession('termux-test-persist')
        const second = await startTerminalBot({
            authDir: dir,
            askPhone: async () => { throw new Error('Saved session should not prompt') },
            createSocket: () => secondSocket,
            sessionId: 'termux-test-persist',
            log: () => {},
        })
        assert.equal(second.auth.state.creds.registered, true)
    } finally {
        removeSession('termux-test-persist')
        await rm(dir, { recursive: true, force: true })
    }
})

test('optional local Meta bridge uses terminal session and is off by default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-terminal-bridge-'))
    const auth = { state: { creds: { registered: true }, keys: {} }, saveCreds: async () => {} }
    const socket = { ev: new EventEmitter(), ws: new EventEmitter() }
    const logs = []
    const config = { token: 'A'.repeat(43), port: 0 }
    try {
        const session = await startTerminalBot({
            authDir: dir, makeAuthState: async () => auth, createSocket: () => socket,
            sessionId: 'termux-test-bridge', log: s => logs.push(s), bridgeConfig: config,
        })
        assert.equal(session.kairoBridge.address().address, '127.0.0.1')
        assert.ok(session.metaTransport)
        socket.ev.emit('connection.update', { connection: 'open' })
        const base = `http://127.0.0.1:${session.kairoBridge.address().port}`
        const status = await fetch(base + '/v1/status', { headers: { authorization: `Bearer ${config.token}` } }).then(res => res.json())
        assert.equal(status.metaAiTransport, 'ready')
        assert.ok(logs.some(s => s.includes('Kairo Meta bridge listening')))
        session.kairoBridge.closeAllConnections()
        await new Promise(resolve => session.kairoBridge.close(resolve))
    } finally {
        removeSession('termux-test-bridge')
        await rm(dir, { recursive: true, force: true })
    }
})
