# Studio Bot local Meta AI bridge (experimental, Stage 2)

This is a local-only bridge from the existing Kairo extension to the linked
WhatsApp Meta AI conversation. Kairo's experimental Meta option uses it; the
bridge itself executes no tools. See `extension/META-AI-EXPERIMENTAL.md` for
setup and the read-only first live test. Kairo's integration remains experimental.

It uses the `first` → `inner` → `last` metadata observed in the owner's
WhatsApp session. It matches the Meta reply's target message ID to the bridge's
prompt and returns the decoded `last` text once. Raw `last` metadata alone is
not considered an answer. Unknown stream formats, missing or undecoded final events, disconnects, and
cancelled requests do not silently become successful results. The returned text
is not JSON-validated at this stage. This exact bridge has only been tested offline with a simulated socket;
real delivery, correlation and final-answer completeness are still unverified.

## Quick local test (no token)

From the gateway repository root, `npm run bot` starts the terminal bot and a
loopback-only bridge without a token. Other programs on this computer can send
messages to Meta through it. Browser-origin requests and the legacy inbox are
blocked in this mode; do not expose it to a network or use it with untrusted
local users. See `extension/META-AI-EXPERIMENTAL.md`. Stop the bot to close it.

## Alternative: authenticated terminal mode

Use Node 22.18–24, install dependencies as documented in `META-AI-TESTING.md`,
and link WhatsApp first. The bridge is disabled by default. In PowerShell, in the
same shell that launches Studio Bot:

```powershell
$env:KAIRO_BRIDGE_ENABLED = 'true'
$env:KAIRO_BRIDGE_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
node terminal.js
```

Optional `KAIRO_BRIDGE_PORT` defaults to `4318`. This creates a new token for
that shell session; a Kairo-side client must use exactly the same token. Treat
it as a password: don't commit, share, or paste it into chat. No token is stored
in Git or intentionally printed. Restarting the bot with the same environment
reuses that shell's token; generating a new one requires configuring the client
again. To turn the bridge off, stop the bot, remove the environment variables,
and start it again.

The server binds to **127.0.0.1 only**, requires the bearer token, refuses browser
origins, and has no CORS support. Do not expose it through a tunnel or reverse
proxy. Any process on the same machine holding the token can send to Meta AI,
so protect the host and the token. Prompts and results go through the user's
existing WhatsApp Meta AI chat, where they may remain in chat history and be
processed by Meta. Avoid including credentials or unrelated private data.

## API

- `GET /v1/status`: with the token, reports `metaAiTransport: "ready"` only
  while the transport is configured and the WhatsApp session reports connected.
  This does **not** prove Meta AI delivery or response support.
- `POST /v1/meta/reply`: JSON body containing exactly `{ "message": "..." }`;
  a nonempty UTF-8 prompt up to 60,000 bytes. Only the fixed Meta AI JID is
  supported—no recipient, executable action or arbitrary network URL is accepted.
  Returns `{ "status": "completed", "reply": "..." }` only after a decoded,
  correlated final reply. The returned text is untrusted and is not validated
  as JSON or executed by the bridge.
- A second request while one is pending returns HTTP 409. One request at a time
  avoids mixing replies in the shared chat. Disconnects and timeouts return an
  error. A failure/cancellation **does not prove the prompt wasn't delivered**;
  nothing retries automatically. Late results are ignored.
- The existing `POST /v1/requests`, `GET` and `DELETE /v1/requests/<id>` remain
  the old in-memory inbox; HTTP 202 there still means **not sent**.

This is not an unrestricted public model API. Kairo validates action replies
and continues applying its own permissions; Meta AI has no direct access to the
local workspace. Do not test edits until the real final reply has been verified.

## Checks

```sh
node --test tests/meta-replies.test.js tests/meta-transport.test.js tests/kairo-bridge.test.js tests/terminal-bot.test.js
npm run test:meta-native
```

`test:meta-native` includes a full local HTTP → real Baileys send path →
synthetic authenticated encrypted reply → HTTP response test. The WebSocket,
WhatsApp server, sender and Meta AI are simulated; no account was contacted.
