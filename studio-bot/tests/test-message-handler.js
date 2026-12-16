import { handleMessage } from '../src/messages/messageHandler.js'

const socket = {
    async sendMessage(chatId, content) {
        console.log('Would send to:', chatId)
        console.log('Message:', content.text)
    },
}

// Pretend an individual sent us a message.
const message = {
    key: {
        remoteJid: '1234567890@s.whatsapp.net',
        fromMe: false,
    },
    message: {
        conversation: 'Hello bot!',
    },
}

await handleMessage(socket, message)