import assert from 'node:assert/strict'
import { requestPairingCode } from '../src/sessions/pairing.js'

const session = {
    auth: {
        state: {
            creds: {
                registered: false,
            },
        },
    },

    socket: {
        async requestPairingCode(phoneNumber) {
            assert.equal(phoneNumber, '2348012345678')

            return 'TEST-CODE'
        },
    },
}

const code = await requestPairingCode(session, '2348012345678')

assert.equal(code, 'TEST-CODE')
console.log('Unlinked session test passed!')

// Pretend this session is already linked.
session.auth.state.creds.registered = true

await assert.rejects(
    () => requestPairingCode(session, '2348012345678'),
    { message: 'This session is already linked' },
)

console.log('Already-linked session test passed!')