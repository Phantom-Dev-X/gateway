import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPairingApp } from '../src/web/pairingServer.js'
import { createPairingController } from '../src/web/pairingController.js'

const accessKey = 'k'.repeat(43)

test('pairing site requires the key, validates input and exposes only pairing status', async () => {
    const calls = []
    const controller = { status: () => ({ status: 'connected', pairingCode: null, error: null }), pair: async phone => { calls.push(phone); return { status: 'ready', pairingCode: '1234-5678', error: null } } }
    const server = createPairingApp({ accessKey, controller }).listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
        assert.equal((await fetch(base + '/')).status, 200)
        assert.equal((await fetch(base + '/api/status')).status, 401)
        assert.equal((await fetch(base + '/api/status', { headers: { 'x-pairing-key': 'bad' } })).status, 401)
        const send = body => fetch(base + '/api/pair', { method: 'POST', headers: { 'x-pairing-key': accessKey, 'content-type': 'application/json' }, body: JSON.stringify(body) })
        assert.equal((await send({ phone: '+15551234567' })).status, 400)
        assert.equal((await send({ phone: '15551234567', extra: 1 })).status, 400)
        const result = await send({ phone: '15551234567' })
        assert.equal(result.status, 202)
        assert.equal((await result.json()).pairingCode, '1234-5678')
        assert.deepEqual(calls, ['15551234567'])
        assert.equal((await fetch(base + '/api/status', { headers: { 'x-pairing-key': accessKey } })).status, 200)
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('controller prevents concurrent pairing and resumes existing credentials', async () => {
    let session
    let initCount = 0
    let starts = 0
    const controller = createPairingController({ sessionId: 'test', initializeDatabase: async () => { initCount++ }, getSession: () => session, startSession: async (_id, opts) => { starts++; opts.onCode('4321-8765'); session = { status: 'ready' } } })
    const [a, b] = await Promise.all([controller.pair('15551234567'), controller.pair('15551234567')])
    assert.equal(starts, 1)
    assert.equal(initCount, 1)
    assert.equal(a.pairingCode, '4321-8765')
    assert.equal(b.status, 'starting')
    session.status = 'connected'
    assert.equal(controller.status().pairingCode, null)
    let resumed = false
    const resume = createPairingController({ sessionId: 'test', initializeDatabase: async () => {}, getSession: () => null, startSession: async () => { resumed = true } })
    await resume.resumeIfPresent(async () => true)
    assert.equal(resumed, true)
})
