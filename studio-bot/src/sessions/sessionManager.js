import makeWASocket from '@whiskeysockets/baileys'
import { attachSessionEvents } from './sessionEvents.js'
import { attachPairingListener } from './pairing.js'
import pino from 'pino'

const sessions = new Map()

export function addSession(sessionId, session) {
    if (sessions.has(sessionId)) {
        throw new Error('This session is already running')
    }

    sessions.set(sessionId, session)
}

export function getSession(sessionId) {
    return sessions.get(sessionId)
}

export function removeSession(sessionId) {
    sessions.delete(sessionId)
}



export async function prepareSession(sessionId, dependencies = {}) {
    const session = {
        id: sessionId,
        status: 'preparing',
        auth: null,
        metaTransport: dependencies.metaTransport ?? null,
    }

    // Register first so this process rejects a duplicate session ID.
    addSession(sessionId, session)

    try {
        const createAuthState = dependencies.createAuthState ?? (await import('./authState.js')).createPostgresAuthState
        session.auth = await createAuthState(sessionId)
        session.status = 'ready'

        return session
    } catch (error) {
        // Remove the entry if preparation fails.
        removeSession(sessionId)
        throw error
    }
}


function openSessionSocket(session, options = {}, dependencies = {}) {
    const isLinked = session.auth.state.creds.registered

    if (!isLinked) {
        if (
            !options.phoneNumber ||
            typeof options.onCode !== 'function' ||
            typeof options.onError !== 'function'
        ) {
            throw new Error('Pairing details are required for an unlinked session')
        }
    }

    const createSocket = dependencies.createSocket ?? makeWASocket

    const socket = createSocket({
        auth: session.auth.state,
        logger: pino({ level: 'silent' }),
    })
    session.socket = socket

    if (!isLinked) {
        attachPairingListener(
            session,
            options.phoneNumber,
            options.onCode,
            options.onError,
        )
    }

    session.events = attachSessionEvents(socket, session)
    let restartRequested = false

    socket.ev.on('connection.update', ({ connection }) => {
        // Ignore events from an old socket or a removed session.
        if (session.socket !== socket || getSession(session.id) !== session) {
            return
        }

        if (connection === 'open') {
            session.restartAttempts = 0
            return
        }

        if (
            connection !== 'close' ||
            session.disconnectKind === 'logged-out' ||
            session.status !== 'disconnected' ||
            restartRequested
        ) {
            return
        }

        restartRequested = true
        session.restartAttempts = (session.restartAttempts ?? 0) + 1

        if (session.restartAttempts > 3) {
            session.status = 'restart-error'
            console.error('Session restart limit reached.')
            return
        }

        // Back off on ordinary disconnects; WhatsApp may need time before it
        // accepts a replacement connection.
        const delay = session.disconnectKind === 'restart-required'
            ? 0
            : 5_000 * session.restartAttempts

        setTimeout(() => {
            if (session.socket !== socket || getSession(session.id) !== session) {
                return
            }

            restartSession(session.id, options, dependencies).catch(() => {
                console.error('Could not restart the session.')
            })
        }, delay)
    })

    return session
}

export async function startSession(sessionId, options = {}, dependencies = {}) {
    const session = await prepareSession(sessionId, dependencies)

    try {
        return openSessionSocket(session, options, dependencies)
    } catch (error) {
        removeSession(sessionId)
        throw error
    }
}



export async function restartSession(sessionId, options = {}, dependencies = {}) {
    const session = getSession(sessionId)

    if (!session) {
        throw new Error('Session not found')
    }

    if (
        (session.disconnectKind !== 'restart-required' && session.disconnectKind !== 'other') ||
        session.status !== 'disconnected'
    ) {
        throw new Error('Session is not ready for a restart')
    }

    const previousEvents = session.events
    session.status = 'restarting'

    try {
        await previousEvents.waitForCredentialSaves()

        if (getSession(sessionId) !== session) {
            throw new Error('Session was removed during restart')
        }

        return openSessionSocket(session, options, dependencies)
    } catch (error) {
        if (session.status !== 'auth-error') {
            session.status = 'restart-error'
        }

        throw error
    }
}