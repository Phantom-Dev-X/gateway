export function createPairingController({ sessionId, startSession, getSession, initializeDatabase }) {
    let code = null
    let error = null
    let starting = false
    let initializing
    const init = () => initializing ??= Promise.resolve().then(initializeDatabase).catch(err => { initializing = undefined; throw err })
    function status() {
        const session = getSession(sessionId)
        return { status: starting ? 'starting' : session?.status ?? 'not-started', pairingCode: ['connected', 'disconnected', 'auth-error', 'restart-error'].includes(session?.status) ? null : code, error }
    }
    async function pair(phone) {
        if (starting || getSession(sessionId)) return status()
        starting = true
        error = null
        code = null
        try {
            await init()
            await startSession(sessionId, {
                phoneNumber: phone,
                onCode: value => { code = value },
                onError: () => { error = 'WhatsApp could not provide a pairing code.' },
            })
        } catch (err) {
            error = 'Session could not start. Check the service logs and database.'
            console.error('Pairing session could not start:', err?.code ?? 'unknown error')
            throw err
        } finally { starting = false }
        return status()
    }
    async function resumeIfPresent(hasStoredCredentials) {
        if (starting || getSession(sessionId)) return
        starting = true
        try {
            await init()
            if (await hasStoredCredentials(sessionId)) await startSession(sessionId)
        } catch (err) {
            error = 'Could not resume a session. If not linked yet, request a pairing code.'
            console.error('Session resume skipped:', err?.code ?? 'unknown error')
        } finally { starting = false }
    }
    return { status, pair, resumeIfPresent }
}
