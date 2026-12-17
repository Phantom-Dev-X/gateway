import http from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'

const MAX_BODY_BYTES = 16 * 1024
const MAX_MESSAGE_LENGTH = 8000
const MAX_REQUESTS = 20
const RETENTION_MS = 5 * 60 * 1000
const META_BODY_BYTES = 80 * 1024
const META_PROMPT_BYTES = 60_000

export function bridgeConfigFromEnv(env = process.env) {
    if (!env.KAIRO_BRIDGE_ENABLED || env.KAIRO_BRIDGE_ENABLED === 'false') return null
    if (env.KAIRO_BRIDGE_ENABLED !== 'true') throw new Error('KAIRO_BRIDGE_ENABLED must be true or false')
    const localNoToken = env.KAIRO_BRIDGE_LOCAL_NO_TOKEN === 'true'
    if (env.KAIRO_BRIDGE_LOCAL_NO_TOKEN && !['true', 'false'].includes(env.KAIRO_BRIDGE_LOCAL_NO_TOKEN)) throw new Error('Invalid local bridge configuration')
    const token = localNoToken ? undefined : env.KAIRO_BRIDGE_TOKEN
    if (!localNoToken && (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token))) {
        throw new Error('KAIRO_BRIDGE_TOKEN must be a 43–128 character base64url token')
    }
    const rawPort = env.KAIRO_BRIDGE_PORT ?? '4318'
    if (!/^[0-9]+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
        throw new Error('KAIRO_BRIDGE_PORT must be a port from 1 to 65535')
    }
    return localNoToken ? { localNoToken: true, port: Number(rawPort) } : { token, port: Number(rawPort) }
}

function hash(value) {
    return createHash('sha256').update(value).digest()
}

function writeJson(res, status, data) {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    })
    res.end(JSON.stringify(data))
}

// The legacy inbox remains unchanged. The separate opt-in Meta endpoint waits
// for a correlated, decoded final response; it never exposes arbitrary JIDs.
export function createKairoBridge({ token, localNoToken = false, getSessionStatus = () => 'unknown', now = Date.now, metaTransport = null }) {
    if (typeof localNoToken !== 'boolean' || (!localNoToken && (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token)))) {
        throw new Error('Invalid bridge token')
    }
    const tokenHash = localNoToken ? null : hash(token)
    const requests = new Map()
    function prune() {
        const cutoff = now() - RETENTION_MS
        for (const [id, item] of requests) {
            if (item.createdAt <= cutoff) requests.delete(id)
        }
    }
    const timer = setInterval(prune, 30_000)
    timer.unref()
    const server = http.createServer((req, res) => {
        // Browser origins are not needed by Kairo's local backend. Do not add CORS.
        if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
            writeJson(res, 403, { error: 'Browser requests are not allowed' })
            req.resume()
            return
        }
        // This local-test mode has no user authentication. Restrict it to the
        // literal loopback host, block browser fetches and legacy inbox routes.
        // Other local programs can still send requests: it is not a security boundary.
        if (localNoToken) {
            if (req.headers.host !== `127.0.0.1:${server.address()?.port}` || req.headers['x-kairo-local'] !== '1') {
                writeJson(res, 403, { error: 'Local Kairo requests only' }); req.resume(); return
            }
        } else {
            const match = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(req.headers.authorization ?? '')
            if (!match || !timingSafeEqual(tokenHash, hash(match[1]))) {
                writeJson(res, 401, { error: 'Unauthorized' }); req.resume(); return
            }
        }
        prune()
        const path = req.url
        if (localNoToken && path !== '/v1/status' && path !== '/v1/meta/reply') {
            writeJson(res, 404, { error: 'Not found' }); req.resume(); return
        }
        if (req.method === 'GET' && path === '/v1/status') {
            let sessionStatus = 'unknown'
            try { sessionStatus = getSessionStatus() } catch { /* do not expose internal errors */ }
            writeJson(res, 200, { sessionStatus, metaAiTransport: metaTransport && sessionStatus === 'connected' ? 'ready' : 'unavailable', pendingRequests: requests.size })
            return
        }
        if (req.method === 'POST' && path === '/v1/meta/reply') {
            if (!metaTransport) { req.resume(); return writeJson(res, 503, { error: 'Meta AI transport unavailable' }) }
            if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
                req.resume(); return writeJson(res, 415, { error: 'Content-Type must be application/json' })
            }
            if (Number(req.headers['content-length'] ?? 0) > META_BODY_BYTES) {
                req.resume(); return writeJson(res, 413, { error: 'Request too large' })
            }
            let size = 0, rejected = false
            const chunks = []
            req.on('data', chunk => {
                size += chunk.length
                if (size > META_BODY_BYTES) {
                    rejected = true; chunks.length = 0
                    writeJson(res, 413, { error: 'Request too large' }); req.resume()
                } else if (!rejected) chunks.push(chunk)
            })
            req.on('end', async () => {
                if (rejected || res.destroyed) return
                let body
                try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
                    return writeJson(res, 400, { error: 'Invalid JSON' })
                }
                if (!body || typeof body !== 'object' || Array.isArray(body) ||
                    Object.keys(body).length !== 1 || typeof body.message !== 'string' ||
                    !body.message.trim() || Buffer.byteLength(body.message, 'utf8') > META_PROMPT_BYTES) {
                    return writeJson(res, 400, { error: 'Expected one nonempty message of at most 60000 UTF-8 bytes' })
                }
                const controller = new AbortController()
                const closed = () => { if (!res.writableEnded) controller.abort() }
                res.once('close', closed)
                try {
                    const reply = await metaTransport.request(body.message, { signal: controller.signal })
                    writeJson(res, 200, { status: 'completed', reply })
                } catch (error) {
                    if (controller.signal.aborted) return
                    const reason = String(error?.message ?? '')
                    if (/already pending/.test(reason)) return writeJson(res, 409, { error: 'Meta AI is handling another request' })
                    if (/not connected|disconnected|session changed/.test(reason)) return writeJson(res, 503, { error: 'WhatsApp connection unavailable; delivery may be unknown' })
                    if (/timeout/.test(reason)) return writeJson(res, 504, { error: 'Meta AI did not complete; delivery may be unknown' })
                    return writeJson(res, 502, { error: 'Meta AI request failed; delivery may be unknown' })
                } finally { res.removeListener('close', closed) }
            })
            req.on('error', () => {})
            return
        }
        const requestMatch = /^\/v1\/requests\/([0-9a-f-]{36})$/.exec(path ?? '')
        if (requestMatch && (req.method === 'GET' || req.method === 'DELETE')) {
            const item = requests.get(requestMatch[1])
            if (!item) return writeJson(res, 404, { error: 'Request not found or expired' })
            if (req.method === 'DELETE') {
                requests.delete(requestMatch[1])
                return writeJson(res, 200, { id: requestMatch[1], status: 'cancelled' })
            }
            return writeJson(res, 200, { id: requestMatch[1], status: 'waiting_for_transport', createdAt: new Date(item.createdAt).toISOString() })
        }
        if (req.method !== 'POST' || path !== '/v1/requests') {
            req.resume()
            return writeJson(res, 404, { error: 'Not found' })
        }
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
            req.resume()
            return writeJson(res, 415, { error: 'Content-Type must be application/json' })
        }
        if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
            req.resume()
            return writeJson(res, 413, { error: 'Request too large' })
        }
        let size = 0
        const chunks = []
        let rejected = false
        req.on('data', chunk => {
            size += chunk.length
            if (size > MAX_BODY_BYTES) {
                rejected = true
                chunks.length = 0
                writeJson(res, 413, { error: 'Request too large' })
                req.resume()
            } else if (!rejected) chunks.push(chunk)
        })
        req.on('end', () => {
            if (rejected || res.destroyed) return
            let body
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
                return writeJson(res, 400, { error: 'Invalid JSON' })
            }
            if (!body || typeof body !== 'object' || Array.isArray(body) ||
                Object.keys(body).length !== 1 || typeof body.message !== 'string' ||
                !body.message.trim() || body.message.length > MAX_MESSAGE_LENGTH) {
                return writeJson(res, 400, { error: 'Expected a nonempty message of at most 8000 characters' })
            }
            prune()
            if (requests.size >= MAX_REQUESTS) return writeJson(res, 503, { error: 'Inbox is full' })
            const id = randomUUID()
            const createdAt = now()
            requests.set(id, { message: body.message, createdAt })
            writeJson(res, 202, { id, status: 'waiting_for_transport', expiresAt: new Date(createdAt + RETENTION_MS).toISOString() })
        })
        req.on('error', () => { /* connection closed; never log request contents */ })
    })
    server.maxConnections = 32
    // A valid Meta reply can take longer than 15 seconds.
    server.timeout = 150_000
    server.headersTimeout = 10_000
    server.requestTimeout = 15_000
    server.on('close', () => { clearInterval(timer); requests.clear(); metaTransport?.detach('Kairo bridge stopped') })
    return server
}

export function startKairoBridge(config, getSessionStatus, metaTransport = null) {
    const server = createKairoBridge({ token: config.token, localNoToken: config.localNoToken === true, getSessionStatus, metaTransport })
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, '127.0.0.1', () => {
            server.removeListener('error', reject)
            // Avoid unhandled server errors after startup; no request data is logged.
            server.on('error', () => console.error('Kairo bridge server error.'))
            resolve(server)
        })
    })
}
