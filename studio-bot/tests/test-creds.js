import { randomUUID } from 'node:crypto'
import { BufferJSON } from '@whiskeysockets/baileys'
import { pool } from '../src/database/db.js'
import { loadCreds, saveCreds } from '../src/sessions/authState.js'


const sessionId = randomUUID()

try {
    // No row exists for this new ID, so this creates initial creds.
    const original = await loadCreds(sessionId)

    // Encrypt and save them.
    await saveCreds(sessionId, original)

    // Load and decrypt them from the database.
    const restored = await loadCreds(sessionId)

    // Compare their JSON representations without printing the creds.
    const originalJson = JSON.stringify(original, BufferJSON.replacer)
    const restoredJson = JSON.stringify(restored, BufferJSON.replacer)

    const matches = originalJson === restoredJson

    console.log('Stored JSON matches:', matches)

    if (!matches) {
        process.exitCode = 1
    }
} catch (error) {
    console.error('Test failed:', error.message)
    process.exitCode = 1
} finally {
    // Delete only the test entry for this temporary session.
    await pool.query(
        `DELETE FROM bot_private.auth_entries
     WHERE session_id = $1 AND entry_type = $2 AND entry_id = $3`,
        [sessionId, 'creds', 'main'],
    )

    await pool.end()
}