import { handleMessage } from '../messages/messageHandler.js'
import { forwardMetaTestReply } from '../messages/metaTest.js'
import { classifyDisconnect } from './disconnect.js'

export function attachSessionEvents(socket, session) {
    let saveQueue = Promise.resolve()
    let saveFailed = false

    socket.ev.on('creds.update', () => {
        if (saveFailed) {
            return
        }

        saveQueue = saveQueue.then(() => session.auth.saveCreds())

        saveQueue.catch(() => {
            if (!saveFailed) {
                saveFailed = true
                session.status = 'auth-error'
                console.error('Could not save session credentials.')
                Promise.resolve()
                    .then(() => socket.end(new Error('Credential persistence failed')))
                    .catch(() => {
                        console.error('Could not stop the socket after the save failure.')
                    })
            }
        })
    })

    socket.ev.on('connection.update', (update) => {

        const { connection } = update

        if (connection === 'open') {
            if (!saveFailed) {
                session.status = 'connected'
            }

            console.log('WhatsApp session connected.')
        }

        if (connection === 'close') {
            const reason = update.lastDisconnect?.error?.output?.statusCode

            session.disconnectReason = reason ?? null
            session.disconnectKind = classifyDisconnect(session.disconnectReason)

            if (!saveFailed) {
                session.status = 'disconnected'
            }

            console.log(`WhatsApp session disconnected (code ${reason ?? 'unknown'}).`)
        }
    })

    socket.ev.on('messages.upsert', ({ type, messages }) => {

        const now = Date.now()
        if (type !== 'notify' || saveFailed) {
            return
        }


        for (const message of messages) {


            handleMessage(socket, message, now).catch(() => {
                console.error('Could not handle an incoming message.')
            })
        }
    })

    socket.ev.on('messages.update', (updates) => {
        if (saveFailed || !Array.isArray(updates)) return
        for (const item of updates) {
            if (!item?.key || !item.update?.message) continue
            forwardMetaTestReply(socket, { key: item.key, message: item.update.message }).catch(() => {
                console.error('Could not forward a possible Meta AI update.')
            })
        }
    })

    return {
        waitForCredentialSaves: () => saveQueue,
    }
}