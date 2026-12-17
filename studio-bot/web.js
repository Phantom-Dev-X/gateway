import { randomBytes, hkdfSync } from 'node:crypto'
import { createPairingApp } from './src/web/pairingServer.js'
import { createPairingController } from './src/web/pairingController.js'
import { normalizePostgresUrl } from './src/database/normalizeUrl.js'

async function main() {
    const rawUrl = process.env.DATABASE_URL
    if (!rawUrl) throw new Error('DATABASE_URL must point to a NEW, separate PostgreSQL database')
    // One-variable deployment tradeoff: encryption key depends on the URL.
    // Changing the URL/password makes existing session entries unreadable.
    process.env.SESSION_ENCRYPTION_KEY ||= Buffer.from(hkdfSync('sha256', Buffer.from(rawUrl), Buffer.from('studio-bot-web-v1'), Buffer.from('whatsapp-session-key'), 32)).toString('base64')
    process.env.DATABASE_URL = normalizePostgresUrl(rawUrl)
    process.env.STUDIO_BOT_WEB_MODE = 'true'
    const [{ pool }, { startSession, getSession }] = await Promise.all([
        import('./src/database/db.js'),
        import('./src/sessions/sessionManager.js'),
    ])
    const sessionId = 'studio-bot-web'
    const controller = createPairingController({
        sessionId, startSession, getSession,
        initializeDatabase: async () => {
            await pool.query('CREATE SCHEMA IF NOT EXISTS bot_private')
            await pool.query(`CREATE TABLE IF NOT EXISTS bot_private.auth_entries (
                session_id text NOT NULL,
                entry_type text NOT NULL,
                entry_id text NOT NULL,
                encrypted_payload jsonb NOT NULL,
                updated_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (session_id, entry_type, entry_id)
            )`)
        },
    })
    const accessKey = randomBytes(32).toString('base64url')
    const port = Number(process.env.PORT ?? 3000)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT')
    const app = createPairingApp({ accessKey, controller })
    app.listen(port, '0.0.0.0', () => {
        console.log(`Studio Bot pairing site listening on port ${port}.`)
        console.log(`PAIRING SITE ACCESS KEY (private; changes on restart): ${accessKey}`)
        controller.resumeIfPresent(async id => {
            const result = await pool.query('SELECT 1 FROM bot_private.auth_entries WHERE session_id = $1 AND entry_type = $2 AND entry_id = $3', [id, 'creds', 'main'])
            return result.rowCount > 0
        })
    })
}
main().catch(error => { console.error('Could not start pairing site:', error.message); process.exitCode = 1 })
