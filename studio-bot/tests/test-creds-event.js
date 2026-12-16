import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { BufferJSON } from '@whiskeysockets/baileys'

import { pool } from '../src/database/db.js'
import { loadCreds } from '../src/sessions/authState.js'
import {
    prepareSession,
    removeSession,
} from '../src/sessions/sessionManager.js'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'

const sessionId = `test-${randomUUID()}`

const socket = {
    ev: new EventEmitter(),
}

try {
    const session = await prepareSession(sessionId)
    const events = attachSessionEvents(socket, session)

    // Pretend Baileys reported a credentials update.
    socket.ev.emit('creds.update')

    // Wait for the listener's database save to finish.
    await events.waitForCredentialSaves()

    // Load the saved credentials back from the database.
    const restored = await loadCreds(sessionId)

    const originalJson = JSON.stringify(
        session.auth.state.creds,
        BufferJSON.replacer,
    )

    const restoredJson = JSON.stringify(restored, BufferJSON.replacer)

    console.log('Credentials saved by event:', originalJson === restoredJson)
} catch (error) {
    console.error('Credentials event test failed:', error.message)
    process.exitCode = 1
} finally {
    removeSession(sessionId)

    try {
        // Delete only this test session's main credentials row.
        await pool.query(
            `DELETE FROM bot_private.auth_entries
       WHERE session_id = $1 AND entry_type = $2 AND entry_id = $3`,
            [sessionId, 'creds', 'main'],
        )
    } finally {
        await pool.end()
    }
}