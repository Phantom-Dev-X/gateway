import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { useMultiFileAuthState } from '@whiskeysockets/baileys'
import { promptPhoneNumber } from './prompt.js'
import { startSession } from '../sessions/sessionManager.js'
import { bridgeConfigFromEnv, startKairoBridge } from '../kairo/bridge.js'
import { MetaTransport } from '../kairo/metaTransport.js'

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
    bridgeConfig = bridgeConfigFromEnv(),
    makeMetaTransport = () => new MetaTransport(),
    startBridge = startKairoBridge,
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
    const metaTransport = bridgeConfig ? makeMetaTransport() : null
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
        ...(metaTransport ? { metaTransport } : {}),
        ...(createSocket ? { createSocket } : {}),
    })
    if (bridgeConfig) {
        try {
            session.kairoBridge = await startBridge(bridgeConfig, () => session.status, metaTransport)
            log(`Kairo Meta bridge listening on 127.0.0.1:${bridgeConfig.port}${bridgeConfig.localNoToken ? ' (local test mode: no token; local apps can access it)' : ''}.`)
        } catch (error) {
            metaTransport.detach('Kairo bridge could not start')
            logError(error?.code === 'EADDRINUSE' ? `Could not start the Kairo Meta bridge: port ${bridgeConfig.port} is already in use. Stop the other bridge or choose another port.` : 'Could not start the Kairo Meta bridge; Studio Bot remains available.')
        }
    }
    log('Keep Studio Bot running. Use .sendmetareal in your self chat to test Meta AI.')
    return session
}
