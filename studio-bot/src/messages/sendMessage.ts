export async function sendMessage({ chatId, reply, socket, BOT_MARKER = '\u200B\u2060\u200C\u200D\u2063', message, now, }: any) {

    function injectBotMarkers({ timedReply, BOT_MARKER }: any) {
        let finishedMessage = BOT_MARKER + timedReply.toString()
        return finishedMessage
    }
    const seconds = ((Date.now() - now) / 1000).toFixed(2)
    const timedReply = `${reply}\nPrepared in ${seconds} seconds`
    await socket.sendMessage(chatId,
        {
            text: injectBotMarkers({ timedReply, BOT_MARKER }),
        },
        {
            quoted: message
        }
    )
    console.log(((Date.now() - now) / 1000).toFixed(2))

}