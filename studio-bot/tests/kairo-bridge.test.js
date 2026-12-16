import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKairoBridge, bridgeConfigFromEnv, startKairoBridge } from '../src/kairo/bridge.js'

const token = 'A'.repeat(43)
async function withBridge(fn, options = {}) {
    const server = createKairoBridge({ token, getSessionStatus: () => 'connected', ...options })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const request = async (path, { method = 'GET', body, headers = {} } = {}) => {
        const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, ...headers }, body })
        return { status: res.status, data: await res.json() }
    }
    try { await fn(request) } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
}
const json = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('disabled by default; invalid configuration fails closed', () => {
    assert.equal(bridgeConfigFromEnv({}), null)
    assert.equal(bridgeConfigFromEnv({ KAIRO_BRIDGE_ENABLED: 'false' }), null)
    assert.throws(() => bridgeConfigFromEnv({ KAIRO_BRIDGE_ENABLED: 'yes' }))
    assert.throws(() => bridgeConfigFromEnv({ KAIRO_BRIDGE_ENABLED: 'true', KAIRO_BRIDGE_TOKEN: 'short' }))
    assert.throws(() => bridgeConfigFromEnv({ KAIRO_BRIDGE_ENABLED: 'true', KAIRO_BRIDGE_TOKEN: token, KAIRO_BRIDGE_PORT: '0' }))
    assert.deepEqual(bridgeConfigFromEnv({ KAIRO_BRIDGE_ENABLED: 'true', KAIRO_BRIDGE_TOKEN: token }), { token, port: 4318 })
})

test('authenticates, rejects browser origins, and reports session without claiming Meta AI', async () => {
    await withBridge(async request => {
        assert.equal((await request('/v1/status', { headers: { authorization: 'Bearer wrong' } })).status, 401)
        assert.equal((await request('/v1/status', { headers: { origin: 'https://example.com' } })).status, 403)
        assert.equal((await request('/v1/status', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 403)
        assert.deepEqual((await request('/v1/status')).data, { sessionStatus: 'connected', metaAiTransport: 'unavailable', pendingRequests: 0 })
    })
})

test('receives, checks and cancels messages without echoing their contents', async () => {
    await withBridge(async request => {
        const result = await request('/v1/requests', json({ message: 'private text' }))
        assert.equal(result.status, 202)
        assert.equal(result.data.status, 'waiting_for_transport')
        assert.ok(result.data.id)
        assert.ok(!JSON.stringify(result.data).includes('private text'))
        const path = '/v1/requests/' + result.data.id
        assert.equal((await request(path)).data.status, 'waiting_for_transport')
        assert.equal((await request(path, { method: 'DELETE' })).data.status, 'cancelled')
        assert.equal((await request(path)).status, 404)
    })
})

test('validates input and rejects destinations, oversized and malformed requests', async () => {
    await withBridge(async request => {
        assert.equal((await request('/v1/requests', { method: 'POST', body: '{}' })).status, 415)
        assert.equal((await request('/v1/requests', { ...json({ message: 'x' }), body: '{' })).status, 400)
        for (const body of [{ message: '' }, { message: '  ' }, { message: 'a'.repeat(8001) }, { message: 'x', to: '123' }, [], { message: 3 }]) {
            assert.equal((await request('/v1/requests', json(body))).status, 400)
        }
        assert.equal((await request('/v1/requests', json({ message: 'a'.repeat(17000) }))).status, 413)
        assert.equal((await request('/v1/send', json({ message: 'x' }))).status, 404)
        assert.equal((await request('/v1/status')).data.pendingRequests, 0)
    })
})

test('bounds the queue and expires retained messages', async () => {
    let clock = Date.now()
    await withBridge(async request => {
        let id
        for (let i = 0; i < 20; i++) {
            const item = await request('/v1/requests', json({ message: `message ${i}` }))
            assert.equal(item.status, 202)
            id ??= item.data.id
        }
        assert.equal((await request('/v1/requests', json({ message: 'overflow' }))).status, 503)
        clock += 300_000
        assert.equal((await request('/v1/requests/' + id)).status, 404)
        assert.equal((await request('/v1/status')).data.pendingRequests, 0)
        assert.equal((await request('/v1/requests', json({ message: 'new' }))).status, 202)
    }, { now: () => clock })
})

test('startup helper binds only to IPv4 loopback', async () => {
    const server = await startKairoBridge({ token, port: 0 }, () => 'disconnected')
    try { assert.equal(server.address().address, '127.0.0.1') }
    finally { await new Promise(resolve => server.close(resolve)) }
})
