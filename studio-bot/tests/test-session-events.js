import { EventEmitter } from 'node:events'
import { attachSessionEvents } from '../src/sessions/sessionEvents.js'

// A pretend socket for testing.
const socket = {
    ev: new EventEmitter(),
}

const session = {
    status: 'ready',
}

attachSessionEvents(socket, session)

// Pretend Baileys reported that the connection opened.
socket.ev.emit('connection.update', {
    connection: 'open',
})

console.log('Status after open:', session.status)

// Pretend Baileys reported that the connection closed.
socket.ev.emit('connection.update', {
    connection: 'close',
})

console.log('Status after close:', session.status)