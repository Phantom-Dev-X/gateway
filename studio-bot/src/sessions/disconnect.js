import { DisconnectReason } from '@whiskeysockets/baileys'

export function classifyDisconnect(reason) {
    if (reason === DisconnectReason.restartRequired) {
        return 'restart-required'
    }

    if (reason === DisconnectReason.loggedOut) {
        return 'logged-out'
    }

    return 'other'
}