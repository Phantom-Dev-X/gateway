import { CommandHandler } from "./commandHandler.js";
import { sendMessage } from "./sendMessage.js";
import { parseMetaTestCommand, startMetaTest, forwardMetaTestReply, cancelMetaTest } from "./metaTest.js";
import { isOwnCommandSendEcho, parseDirectMessageCommand, sendDirectText } from "./directMessage.js";

export async function handleMessage(socket, message, now) {
    if (isOwnCommandSendEcho(message)) return

    const chatId = message.key?.remoteJid

    if (!chatId || !message.message) {
        return
    }

    const text = message.message.conversation
        ?? message.message.extendedTextMessage?.text

    const isChannel = chatId.endsWith('@newsletter')
    const BOT_MARKER = '\u200B\u2060\u200C\u200D\u2063'

    if (text?.startsWith(BOT_MARKER)) {
        return
    }

    // Channel pathway: fromMe may be false.
    if (isChannel) {
        if (text?.startsWith('> .')) {
            console.log('Channel command detected')

            await socket.sendMessage(chatId, {
                text: BOT_MARKER + 'Testing channel response!',
            },
            )
        }

        return
    }

    // Avoid running commands typed in a native bot chat as owner commands.
    if (chatId.endsWith('@bot') && message.key?.fromMe) return

    // Regular chat pathway: only accept our own messages.
    if (!message.key?.fromMe) {
        await forwardMetaTestReply(socket, message)
        return
    }

    if (text?.startsWith('.')) {
        if (text.trim().toLowerCase() === '.metacancel') {
            await sendMessage({ chatId, reply: cancelMetaTest(socket, chatId), socket, BOT_MARKER, message, now })
            return
        }
        const meta = parseMetaTestCommand(text)
        if (meta) {
            const reply = chatId.endsWith('@g.us') ? 'Use a private chat for Meta AI tests, not a group.' : meta.error ?? await startMetaTest(socket, chatId, meta)
            await sendMessage({ chatId, reply, socket, BOT_MARKER, message, now })
            return
        }
        const direct = parseDirectMessageCommand(text)
        if (direct) {
            let reply = direct.error
            if (!reply) {
                try {
                    await sendDirectText(socket, direct.jid, direct.text)
                    reply = 'Send request completed. Delivery and replies are not guaranteed.'
                } catch {
                    reply = 'Could not complete the send request. Delivery is unconfirmed; check before retrying.'
                }
            }
            await sendMessage({ chatId, reply, socket, BOT_MARKER, message, now })
            return
        }
        const reply = CommandHandler(text)

        await sendMessage({
            chatId,
            reply,
            socket,
            BOT_MARKER,
            message,
            now,
        })
    }
}