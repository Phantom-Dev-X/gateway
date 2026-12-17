// One-command local testing. This deliberately avoids touching existing
// WhatsApp credentials or the web bot's database.
import { bridgeConfigFromEnv } from './src/kairo/bridge.js'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 18) || major >= 25) {
    console.error('Studio Bot needs Node.js 22.18–24. Check with node --version.')
    process.exitCode = 1
} else {
    process.env.KAIRO_BRIDGE_ENABLED = 'true'
    process.env.KAIRO_BRIDGE_LOCAL_NO_TOKEN = 'true'
    try {
        const config = bridgeConfigFromEnv()
        if (process.argv.includes('--check')) {
            // Fail early if dependencies are missing; never connect to WhatsApp.
            await import('@whiskeysockets/baileys')
            console.log(`Studio Bot prerequisites OK; local bridge port ${config.port}. No WhatsApp connection was started.`)
        } else {
            console.log('Starting Studio Bot and local Kairo Meta bridge. Keep this window open.')
            console.log('Local test mode has no token: other programs on this computer can use the bridge.')
            await import('./terminal.js')
        }
    } catch (error) {
        console.error('Could not start Studio Bot:', error?.code === 'ERR_MODULE_NOT_FOUND' ? 'Dependencies missing. In studio-bot run pnpm install --prod --frozen-lockfile.' : error.message)
        process.exitCode = 1
    }
}
