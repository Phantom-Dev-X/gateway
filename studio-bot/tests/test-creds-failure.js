import { EventEmitter } from 'node:events'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'
import assert from 'node:assert/strict'

const socket = {
    ev: new EventEmitter(),
}

let attempts = 0

const session = {
    status: 'ready',

    auth: {
        async saveCreds() {
            attempts++
            throw new Error('Pretend database failure')
        },
    },
}

const events = attachSessionEvents(socket, session)

socket.ev.emit('creds.update')

try {
    await events.waitForCredentialSaves()
} catch {
    console.log('The queued save failed, as expected.')
}

console.log('Session status:', session.status)

// Try another update after the failure.
socket.ev.emit('creds.update')

console.log('Save attempts:', attempts)



// Pretend the socket closes after the credential save failed.
socket.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: {
        error: {
            output: {
                statusCode: 515,
            },
        },
    },
})

assert.equal(session.status, 'auth-error')
assert.equal(session.disconnectReason, 515)

console.log('Auth error and disconnect reason test passed! ✅')
