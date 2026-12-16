export async function requestPairingCode(session, phoneNumber) {
    if (!session.socket) {
        throw new Error('Session socket has not been created')
    }

    if (session.auth.state.creds.registered) {
        throw new Error('This session is already linked')
    }

    return session.socket.requestPairingCode(phoneNumber)
}



export function attachPairingListener(session, phoneNumber, onCode, onError) {
    let requested = false

    session.socket.ev.on('connection.update', (update) => {
        if (!update.qr || requested || session.auth.state.creds.registered) {
            return
        }

        requested = true

        requestPairingCode(session, phoneNumber)
            .then((code) => {
                onCode(code)
            })
            .catch((error) => {
                onError(error)
            })
    })
}