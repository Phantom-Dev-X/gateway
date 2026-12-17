import { startTerminalBot } from './src/cli/terminalBot.js'

// New credential files should be private to the Termux user.
process.umask(0o077)
startTerminalBot().catch(error => {
    console.error('Could not start Studio Bot:', error.message)
    process.exitCode = 1
})
