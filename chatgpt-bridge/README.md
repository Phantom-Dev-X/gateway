# Kairo ChatGPT Chrome Bridge 0.2.5 — experimental

Use the accompanying **Kairo 0.16.66 VSIX** and bridge together. This is an unofficial integration, not an OpenAI API. It uses a real, already-signed-in Windows Chrome profile; it does not copy profile files or bypass sign-in. Requests, instructions, selected context and tool results are sent to ChatGPT. Avoid sending secrets. Kairo's regular permission and approval checks remain in effect.

**What 0.2.5 fixes:** Leftover text in the ChatGPT composer is cleared when the bridge loads a conversation, so a stale draft is never sent and never blocks the connection check or the next send. The Kairo extension 0.16.73 also teaches ChatGPT to plan its stack briefly, create files one at a time in small validated chunks instead of one giant message, and it trims oversized old history instead of failing the send.

**Testing:** the bridge and VS Code components have automated simulations, including Chromium page tests and restart/uncertain-send scenarios. This version has not been tested against a live signed-in Windows Chrome/ChatGPT session. ChatGPT page markup and response completion detection can change. Restore Chrome and inspect the chat if anything looks wrong.

## Install and pair a Chrome profile (Windows)

1. Install the supplied **Kairo 0.16.66 VSIX** using VS Code → Extensions → `...` → **Install from VSIX**; reload if prompted.
2. In the Chrome profile already signed into ChatGPT, turn off the previous Kairo ChatGPT bridge at `chrome://extensions` (don't delete any chats or drafts). Extract the new ZIP to a stable folder. Enable Developer mode, choose **Load unpacked**, and select the extracted folder containing `manifest.json`. Repeat installation separately in any other Chrome profile you want to use.
3. Open the new bridge popup via Chrome's puzzle icon and copy its **Extension ID**. Do not send anyone the pairing token.
4. In VS Code run **Kairo: Connect ChatGPT Chrome profile**, accept the privacy notice, choose the same Chrome profile, and paste the bridge Extension ID. Note the displayed port and press **Copy pairing token**.
5. In that profile's bridge popup, enter the port and paste the token, then click **Pair this Chrome profile**. The token is stored in VS Code Secret Storage and the browser extension's local storage; replace clipboard contents after pairing if desired. If you missed the port/token, use **Kairo: Copy ChatGPT pairing token**.
6. Repeat the setup for each additional profile. Selecting a previously paired profile can reuse its pairing. The selected profile is used for new Kairo chat connections; existing linked chats keep their own profile.

## Connect each Kairo chat

1. Select **ChatGPT** in Kairo's model picker. Click **Connect / refresh ChatGPT**. The first connection creates a ChatGPT tab and sends this small initialization message: `Kairo connection check. Reply only KAIRO_READY. No tools or actions are requested.` The bridge saves that new conversation's URL for the Kairo chat.
2. Send your normal request in Kairo. A different Kairo chat connects to a separate ChatGPT conversation. You may minimize Chrome. The browser must remain available; background tabs or verification screens can interrupt operation.
3. After Chrome, VS Code, or PC restart, Kairo can start the saved profile and reopen the saved conversation URL. Use **Connect / refresh ChatGPT** to reopen it explicitly. Do not move the conversation to another account or delete the browser extension's local data if you need the saved links.
4. To change the ChatGPT conversation for the current Kairo chat, click **Start fresh** and confirm. Kairo opens a new tab and sends the initialization message. It does not delete the old ChatGPT conversation or intentionally remove its drafts. The Kairo chat remains associated with its existing Chrome profile. New Kairo chats use the currently selected profile.

Earlier one-tab bridge conversations are not automatically imported; their ChatGPT chats remain available in your browser.

The links are saved locally in the Chrome extension storage in the relevant profile; the Kairo-to-profile association is saved in VS Code workspace storage. They are not synchronized backups. Removing the bridge, clearing its extension data, deleting the Chrome profile, or removing VS Code workspace storage can lose the links. Reinstalling the bridge under a different extension ID will not transfer old Chrome-extension storage automatically. Preserve the prior installation if you need the old links.

## Uncertain sends and diagnostics

- If a send is interrupted, **do not resend immediately**: the message may have reached ChatGPT. Use Connect / refresh; inspect the opened ChatGPT conversation and response before acknowledging that you checked it. If no URL could be recovered, inspect ChatGPT history manually. Starting fresh requires explicit confirmation and never deletes the old chat. It is not guaranteed that cancelling stops a click already dispatched.
- A failed insertion may leave a draft. Inspect it before manually clearing it. The bridge does not intentionally overwrite existing drafts/attachments, compares the entire reconstructed prompt before Send, and stops on unsupported editor markup.
- The bridge popup offers **Inspect current tab (no message)**, **Copy diagnostic**, and **Clear diagnostic**. Inspection and diagnostics report only structural/error details and do not intentionally contain prompts, reply text, actual URLs, chat IDs, or tokens. Review before sharing. Clearing diagnostics does not clear drafts or delete chats.
- There is no automatic resend or fallback to another model after uncertain delivery. One short correction can be sent for a fully received invalid JSON/action response; invalid batches execute no actions, and normal approvals still apply.

## Limits

- Windows automatic profile discovery/launch only. Profile IDs are limited to regular Chrome `Default` and `Profile N` directories in standard installation locations; Chrome, ChatGPT login or verification issues may require your action. No copied cookies or headless login.
- Completion uses a heuristic based on a detected response, Stop button and stable text, not an official API. Version 0.1.5 removed post-send route/reply-ID continuity checks at the user's request: a tab that changes conversation during generation can produce an unrelated reply. Do not change the tab during a request; review outputs and approval prompts. The saved URL itself is not replaced by a transient route.
- Each profile's local bridge processes one request at a time. Concurrent work in the same profile can return busy. ChatGPT images, second-opinion reviews and staged execution are unavailable for this experimental model. The prompt includes Kairo conversation context and tool schemas, with a 60,000-byte request limit.
- Local loopback access is protected with a bearer token and extension origin; other software running as the same user may still be able to access local credentials or the clipboard. Keep your device and token private.

## Development

Run `node --test chatgpt-bridge/*.test.cjs`, and `cd extension && npm test`. Chromium-based simulated tests additionally require `playwright-core` and `CHROME_PATH`. Simulations do not validate live ChatGPT or Windows behavior.
