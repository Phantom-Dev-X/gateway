import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { useMultiFileAuthState } from '@whiskeysockets/baileys'
import { promptPhoneNumber } from './prompt.js'
import { startSession } from '../sessions/sessionManager.js'

const defaultAuthDir = fileURLToPath(new URL('../../auth/termux/', import.meta.url))

// Local-only auth is intended for a single experimental Termux instance.
// It does not open or modify the PostgreSQL database used by the web bot.
export async function startTerminalBot({
    authDir = defaultAuthDir,
    makeAuthState = useMultiFileAuthState,
    askPhone = promptPhoneNumber,
    beginSession = startSession,
    createSocket,
    log = console.log,
    logError = console.error,
    sessionId = 'termux-local',
} = {}) {
    await mkdir(authDir, { recursive: true, mode: 0o700 })
    const auth = await makeAuthState(authDir)
    let phoneNumber
    if (auth.state.creds.registered) {
        log('Saved Termux session found. Reconnecting without a pairing code...')
    } else {
        phoneNumber = await askPhone()
        log('Requesting a WhatsApp pairing code. This can take a moment...')
    }
    const session = await beginSession(sessionId, {
        phoneNumber,
        onCode: code => {
            log(`\nWhatsApp pairing code: ${code}`)
            log('In WhatsApp: Settings > Linked devices > Link a device > Link with phone number instead. Enter the code there.\n')
        },
        onError: () => {
            logError('Could not get a WhatsApp pairing code. Stop the bot and try again; check the number and internet connection.')
        },
    }, {
        createAuthState: async () => auth,
        ...(createSocket ? { createSocket } : {}),
    })
    log('Keep Termux running. After WhatsApp connects, try .sendmetanum in your own WhatsApp chat.')
    return session
}
