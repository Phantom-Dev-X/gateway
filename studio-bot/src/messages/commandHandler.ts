

export function CommandHandler(text: any) {
    switch (text.toLowerCase()) {
        case ".menu":
            return "received .menu naw shouwing the menu."

        case ".ping":
            return "received .ping now sending ping latency"
        default:
            return "unknown commandpls try with the command suggested by anonnymous him self 😂 "
    }
}