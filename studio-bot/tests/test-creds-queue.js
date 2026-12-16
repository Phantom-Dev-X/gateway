import { EventEmitter } from 'node:events'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'

const socket = {
    ev: new EventEmitter(),
}

let saveCount = 0
let releaseFirstSave
let signalFirstStarted

const firstSaveStarted = new Promise((resolve) => {
    signalFirstStarted = resolve
})

const firstSaveGate = new Promise((resolve) => {
    releaseFirstSave = resolve
})

const session = {
    status: 'ready',

    auth: {
        async saveCreds() {
            saveCount++
            const currentSave = saveCount

            console.log('Started save:', currentSave)

            if (currentSave === 1) {
                signalFirstStarted()
                await firstSaveGate
            }

            console.log('Finished save:', currentSave)
        },
    },
}

const events = attachSessionEvents(socket, session)

// Send two updates close together.
socket.ev.emit('creds.update')
socket.ev.emit('creds.update')

// Wait until the first save has started.
await firstSaveStarted

console.log('Saves started before releasing first:', saveCount)

// Let the first save finish.
releaseFirstSave()

// Wait until the queued saves are done.
await events.waitForCredentialSaves()