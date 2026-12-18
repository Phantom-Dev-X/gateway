# Kairo ChatGPT Chrome Bridge — experimental

This connects the ChatGPT model in Kairo to a **normal, already-signed-in Chrome profile**. It uses a local authenticated bridge, not headless Chrome, an API key, or a copied profile. Keep the Chrome tab open. You may minimize Chrome, but background tabs can be paused. Your requests, Kairo instructions, selected files and tool results are sent to ChatGPT and are subject to its service terms and limits. Avoid sending secrets.

## Install and pair (Windows)

1. In VS Code install the supplied **Kairo 0.16.64 VSIX**: Extensions → the `...` menu → **Install from VSIX** → select it, then reload VS Code if asked. Your existing Kairo settings and free/Meta models remain.
2. Extract the separate Chrome-bridge ZIP to a folder you won't move. In the **Chrome profile already signed into ChatGPT**, open `chrome://extensions`, turn on Developer mode, click **Load unpacked**, and select the extracted `kairo-chatgpt-bridge` folder (containing `manifest.json`). You can turn off the older DOM probe; it is not needed for Kairo.
3. In that same Chrome profile, open `https://chatgpt.com/` and click **New chat**. It must be an empty chat at the home URL. Click the puzzle icon → **Kairo ChatGPT Bridge (experimental)**. Copy the **Extension ID** shown in the popup. Close the popup.
4. In VS Code press **Ctrl+Shift+P** → run **Kairo: Connect ChatGPT Chrome tab** → accept the privacy notice → paste that extension ID. VS Code shows a **local port**. Note it and click **Copy pairing token**. If you missed it, run **Kairo: Copy ChatGPT pairing token** to see the port and copy the token again. The token is a secret: do not send it to anyone.
5. Return to that same empty ChatGPT tab. Open the bridge popup, enter the port, paste the token, and click **Connect this ChatGPT tab**. It checks the pairing with Kairo. Keep that ChatGPT tab and Chrome open. Minimize the Chrome window if desired.
6. In Kairo select **ChatGPT (experimental)** in the model picker and send a small message. Your normal Kairo tool and permission approvals remain in force. The first ChatGPT response may take time; a background tab can be throttled. If something is unclear or times out, restore Chrome and inspect the chat **before trying again**.

## Important limits and safety

- This is an unofficial experimental integration. The page selectors and response-completion detection are based on observed behavior and can change; detection is a heuristic. Minimized-window success was observed for a short standalone probe, but the new Kairo integration has **not** been verified in a live signed-in Chrome session.
- The bridge is one-at-a-time and binds the selected ChatGPT tab to the first Kairo chat that uses it. To use a different Kairo chat, disconnect both ends, open a **new Chrome tab** with a new empty ChatGPT chat, then pair again. It never deletes chats or deliberately overwrites an existing draft or attachment.
- It refuses to retry a send with an uncertain outcome and does not silently fall back to another model. If the connection drops or you stop/disconnect during a send, the message **may still arrive**. Check the browser before retrying; disconnecting is not guaranteed to cancel an already-dispatched click. After an uncertain result, stop and start the local bridge, open a new Chrome tab with a new empty chat, and pair again deliberately.
- Close/reload of the selected tab, sign-out, verification pages, changes to Chrome or ChatGPT, browser sleep and rate limits may interrupt the flow. Complete verification normally; no security protections are bypassed. Images are not supported by this bridge and are not automatically sent to another model.
- Responses that request tools must be one valid JSON object. An invalid response or action batch is rejected before any action from that response runs. Normal permissions and confirmations still apply. Second-opinion reviews and staged execution are unavailable for this experimental model; choose another model deliberately for them.
- Currently the prompt includes the current Kairo conversation and available tool schemas, rather than relying on prior ChatGPT history alone. Requests above **60,000 UTF-8 bytes** stop before sending; start a focused Kairo conversation if necessary. No hidden summary model or automatic fallback is used for ChatGPT requests.
- Only one pairing/active request is supported at a time. The bridge listens on `127.0.0.1`, requires your Chrome extension ID plus a fresh secret token, and keeps the token only for the current browser/VS Code sessions. The token is temporarily copied to your system clipboard when you choose that button; replace your clipboard contents after pairing if desired. Other local software with the same user privileges may be able to access your clipboard or browser session.

## Disconnect / remove

Click **Disconnect** in the Chrome bridge popup and run **Kairo: Disconnect ChatGPT Chrome tab** in VS Code. If a request was in flight, inspect ChatGPT before starting again. Remove the Chrome bridge from `chrome://extensions` if you no longer want it. This does not delete your Chrome profile, account, or chats.

## Development and tests

The source is in `chatgpt-bridge/` and `extension/src/gateway/chatgpt*`. Offline tests cover the page-driver decisions, authentication, one-at-a-time dispatch, session isolation, action validation and denied approval. Tests using a simulated page in Chromium are not proof of a real ChatGPT session. Run `node --test chatgpt-bridge/*.test.cjs` and `cd extension && npm test`. The optional simulated-Chromium tests need `playwright-core` and `CHROME_PATH`.
