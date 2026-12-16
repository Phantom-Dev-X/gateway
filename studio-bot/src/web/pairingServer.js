import express from 'express'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

const page = readFileSync(new URL('./pair.html', import.meta.url), 'utf8')
export function createPairingApp({ accessKey, controller }) {
    if (typeof accessKey !== 'string' || accessKey.length < 32) throw new Error('Invalid access key')
    const app = express()
    app.disable('x-powered-by')
    app.use((req, res, next) => {
        res.set('Cache-Control', 'no-store')
        res.set('X-Content-Type-Options', 'nosniff')
        res.set('Referrer-Policy', 'no-referrer')
        res.set('X-Frame-Options', 'DENY')
        res.set('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        next()
    })
    app.get('/', (_req, res) => res.type('html').send(page))
    app.use('/api', (req, res, next) => {
        const key = req.get('x-pairing-key') ?? ''
        const a = createHash('sha256').update(key).digest()
        const b = createHash('sha256').update(accessKey).digest()
        if (!timingSafeEqual(a, b)) return res.status(401).json({ error: 'Invalid access key.' })
        next()
    })
    app.get('/api/status', (_req, res) => res.json(controller.status()))
    app.post('/api/pair', express.json({ limit: '1kb', strict: true }), async (req, res) => {
        if (!req.body || Object.keys(req.body).length !== 1 || typeof req.body.phone !== 'string' || !/^[1-9][0-9]{7,14}$/.test(req.body.phone)) {
            return res.status(400).json({ error: 'Enter the phone number with country code, digits only.' })
        }
        try { return res.status(202).json(await controller.pair(req.body.phone)) }
        catch { return res.status(503).json({ error: 'Could not start pairing. Check the service logs and database configuration.' }) }
    })
    app.use((_err, _req, res, _next) => res.status(400).json({ error: 'Invalid request.' }))
    return app
}
