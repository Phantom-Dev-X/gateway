import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'

import { pool } from './src/database/db.js'
import {
    startSession,
    removeSession,
} from './src/sessions/sessionManager.js'

const sessionId = `test-${randomUUID()}`

const fakeSocket = {
    ev: new EventEmitter(),

    async requestPairingCode() {
        return 'TEST-CODE'
    },
}

let receiveCode
let reportErrory

const codeReceived = new Promise((resolve, reject) => {
    receiveCode = resolve
    reportError = reject
})

try {
    const session = await startSession(
        sessionId,
        {
            phoneNumber: '2348012345678',
            onCode: receiveCode,
            onError: reportError,
        },
        {
            createSocket: () => fakeSocket,
        },
    )

    assert.equal(session.socket, fakeSocket)

    // Pretend the socket is ready for pairing.
    fakeSocket.ev.emit('connection.update', {
        qr: 'fake-qr',
    })

    const code = await codeReceived

    assert.equal(code, 'TEST-CODE')
    console.log('Session startup test passed! ✅')
} catch (error) {
    console.error('Session startup test failed:', error.message)
    process.exitCode = 1
} finally {
    removeSession(sessionId)
    await pool.end()
}