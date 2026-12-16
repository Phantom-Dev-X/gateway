import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { attachPairingListener } from '../src/sessions/pairing.js'

let requests = 0

const session = {
    auth: {
        state: {
            creds: {
                registered: false,
            },
        },
    },

    socket: {
        ev: new EventEmitter(),

        async requestPairingCode() {
            requests++
            return 'TEST-CODE'
        },
    },
}

const codeReceived = new Promise((resolve, reject) => {
    attachPairingListener(
        session,
        '2348012345678',
        resolve,
        reject,
    )
})

// An update without qr should not request a code.
session.socket.ev.emit('connection.update', {
    connection: 'connecting',
})

assert.equal(requests, 0)

// Pretend the readiness signal arrives twice.
session.socket.ev.emit('connection.update', { qr: 'fake-qr' })
session.socket.ev.emit('connection.update', { qr: 'fake-qr' })

const code = await codeReceived

assert.equal(code, 'TEST-CODE')
assert.equal(requests, 1)

console.log('Pairing listener test passed! ✅')