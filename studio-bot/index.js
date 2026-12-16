import { promptPhoneNumber } from './src/cli/prompt.js'
import { startSession } from './src/sessions/sessionManager.js'
import { bridgeConfigFromEnv, startKairoBridge } from './src/kairo/bridge.js'

async function main() {
    const bridgeConfig = bridgeConfigFromEnv()
    const sessionId = process.env.TEST_SESSION_ID

    if (!sessionId) {
        throw new Error('TEST_SESSION_ID is missing from .env')
    }

    const phoneNumber = await promptPhoneNumber()

    const session = await startSession(sessionId, {
        phoneNumber,

        onCode: (code) => {
            console.log('Enter this pairing code in WhatsApp:', code)
        },

        onError: () => {
            console.error('Could not request a pairing code.')
        },
    })

    if (bridgeConfig) {
        try {
            await startKairoBridge(bridgeConfig, () => session.status)
            console.log(`Kairo inbox listening on 127.0.0.1:${bridgeConfig.port}. Meta AI transport is not yet available.`)
        } catch {
            console.error('Could not start the Kairo inbox; continuing without it.')
        }
    }
}

main().catch((error) => {
    console.error('Could not start the test session:', error.message)
    process.exitCode = 1
})