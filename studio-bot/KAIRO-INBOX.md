# Studio Bot: Kairo inbox (experimental)

This builds on the existing Studio Bot session code. **It is not yet a Meta AI bridge.** When enabled, it accepts Kairo messages into a short-lived in-memory inbox. There is currently no consumer: messages are not sent to WhatsApp, Meta AI, or any other recipient, and no replies are produced. Kairo has not yet been changed to use this API. Do not treat HTTP 202 as delivery.

## Starting Studio Bot

Use Node.js 22.18 or later with built-in TypeScript type stripping (or an appropriately configured TypeScript runtime). Install dependencies with `corepack pnpm install --frozen-lockfile`. Studio Bot's entry point imports `.ts` files; Node 20 cannot run those imports directly. Its existing `npm test` references `tsx`, which this repository does not currently declare; the focused tests below do not need it.

The existing session code needs `TEST_SESSION_ID`, `DATABASE_URL`, and `SESSION_ENCRYPTION_KEY` in the process environment. The key must decode from base64 to exactly 32 bytes. The bot does **not** automatically load `.env`; set these variables in your shell or explicitly use a supported Node environment-file option. Supply the new, separate database only when ready; do not use the old database by accident. A URL alone may not be enough: the code expects `bot_private.auth_entries` with the columns and unique constraint used by `src/sessions/authState.js`, and the bundled certificate in `certs/prod-ca-2021.crt` must be appropriate for the new server. No schema was created and no database was contacted as part of this work.

Generate a distinct random inbox token, for example:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Set these process environment variables securely (do not commit or share them):

- `KAIRO_BRIDGE_ENABLED=true` — omitted or `false` leaves the inbox off.
- `KAIRO_BRIDGE_TOKEN` — the generated 43-character token. Use the same token in Kairo's server-side client; it is a password.
- `KAIRO_BRIDGE_PORT` — optional; default `4318`.

Then run `node index.js` and enter the WhatsApp number in international format, digits only. The current entry point asks for a number even for an already-linked session. The inbox starts only after session preparation succeeds. If its port cannot be bound, the bot continues without the inbox and reports an error. Check the logs; do not assume it started. The WhatsApp socket can connect later, and `/v1/status` reports its current state.

## Manual `.msg` command

Once the session is connected, send a message from the linked WhatsApp account containing:

```text
.msg 15551234567 Hello there
.msg 867051314767696@bot Hello
```

Use an international number (the first number above is only an example), or an explicit `@s.whatsapp.net`, `@lid`, or `@bot` JID. The handler accepts this command only on a regular chat message marked `fromMe`; incoming messages from other people cannot trigger it. It uses `sock.sendMessage` and then reports that the send request completed or failed. Neither outcome confirms delivery. Bot JIDs are allowed for experiments but Meta AI delivery and reply handling are not yet verified. Do not automatically forward messages from other people.

`messages.upsert` is an incoming-event notification; it is not the outbound send API. The command handler calls the reusable `sendDirectText` function. A future authenticated Kairo integration can call a shared send path directly after authorization instead of manufacturing an event and falsely setting `fromMe`. The existing Kairo inbox remains a separate non-delivering scaffold and is not wired to this command.

The local tests simulate the WhatsApp socket and message events. No live messages have been sent. The result of sending to an experimental bot JID is unknown.

## Local API

The server binds **only** `127.0.0.1`, not a network interface. Kairo's backend must therefore run on the same machine and network namespace. Do not expose it with a tunnel or reverse proxy: it uses plain HTTP and is not designed for remote access. Browser-origin requests are rejected, and CORS is not enabled. Any local process holding the token can access it; protect the token and host.

Every request requires `Authorization: Bearer <token>`:

- `GET /v1/status` → `sessionStatus`, `metaAiTransport: "unavailable"`, and `pendingRequests`.
- `POST /v1/requests` with `Content-Type: application/json` and exactly `{"message":"..."}` → HTTP 202 with an `id`, `status: "waiting_for_transport"`, and expiration time. Maximum message length: 8,000 UTF-16 code units; total body limit: 16 KiB. No recipient or executable action is accepted.
- `GET /v1/requests/<id>` → waiting status, or 404 if cancelled/expired.
- `DELETE /v1/requests/<id>` → cancel a waiting request.

The inbox holds at most 20 requests for five minutes in process memory, then deletes them; a restart loses them immediately. When full, it returns 503. Do not place secrets or sensitive data in it. There is no persistence, replay protection, idempotency, delivery acknowledgement, or reply retrieval. A retry may create a duplicate. Only the bridge's internal memory holds message text; it is not returned by these endpoints or intentionally logged.

## Local checks

```sh
node --test tests/direct-message.test.js tests/kairo-bridge.test.js tests/prompt-phone.test.js
./node_modules/.bin/tsc --noEmit
```

Tests use a local HTTP listener and simulated status. They do not require a database, WhatsApp account, or Meta AI, and do not prove any of those integrations work. A future transport needs verified Meta AI support, reply correlation, connection/error handling, and an agreed Kairo contract before forwarding can be implemented safely. Kairo must remain in control of tool execution and approvals.
