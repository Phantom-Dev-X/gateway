# Studio Bot: Render pairing and Meta AI test

This website only pairs your WhatsApp account. It does not have a page for sending messages. The Meta AI test commands run in WhatsApp after pairing. Kairo is **not** connected yet.

## Before deployment

- Use a **new, separate PostgreSQL database**, not the old database. Its user must be allowed to create a schema and table. The bot will create `bot_private.auth_entries` if missing; it will not intentionally drop or clear existing data.
- To use only `DATABASE_URL`, the web version derives its session-encryption key from that URL. Anyone who obtains the URL can derive the key; this is weaker than storing an independent secret. **Changing any part of the URL, including the database password, changes the key and makes previously saved sessions unreadable.** You may need to relink. Never post the URL or Render logs publicly. For stronger separation, optionally set a persistent `SESSION_ENCRYPTION_KEY` containing 32 random bytes encoded in base64 **before pairing**, and keep it backed up securely. Switching keys later also prevents the bot from reading existing sessions.
- The default test PIN is `11223344`. It is public and guessable, so it does not protect the pairing site. To secure it, set `PAIRING_SITE_KEY` to a unique 32–128 character base64url secret and redeploy.
- This is an unofficial WhatsApp Web integration. Account enforcement or service changes are possible. There is no guarantee Meta AI supports automated requests.

## Render settings

Create a **Web Service** from the Gateway GitHub repository. Set the Render **Root Directory** to `studio-bot` so Render builds this bot without replacing or changing the existing Kairo Gateway service.

- Runtime: Node.js **24**, pinned in `.node-version` (Node 20 cannot run the bot’s TypeScript imports directly; Netlify Server also needs Node 24).
- Build command: `corepack pnpm install --frozen-lockfile`
- Start command: `node web.js`
- Environment variable: `DATABASE_URL` = connection URL for your new PostgreSQL database.
- Render supplies `PORT` automatically. Run **one instance** only; multiple instances can conflict over the same WhatsApp session.

The site validates PostgreSQL TLS using system certificate authorities plus the repository's bundled Supabase CA. Some providers need a different CA and will fail safely instead of disabling verification. Render's managed database and Supabase connection details, IPv4 availability, permissions, and certificate must be checked with the chosen provider. The URL is not checked into the repository.

Open the Render site, enter the test PIN `11223344` (or your custom `PAIRING_SITE_KEY`), and enter your WhatsApp number in international format, digits only. Get the code, then go to WhatsApp → **Linked devices** → **Link a device** → **Link with phone number** and enter it. Wait for “WhatsApp connected.”

The service tries to resume an already-linked session when it restarts. Pairing/connection problems can require restarting the service. The site PIN is separate from the WhatsApp pairing code.

## Test from WhatsApp

Send these commands **from your linked account**, preferably in your own “message yourself” chat, not a group. Anyone in the chat can see test results. Incoming messages from other people cannot trigger the commands.

```text
.sendmetanum
```

This tries `13135550002@s.whatsapp.net` with the default text “Hello from Studio Bot”. To choose the message:

```text
.sendmetanum Hello Meta AI, what is 2 + 2?
```

To test the JID the user requested:

```text
.sendmetajid
.sendmetajid Hello Meta AI, what is 2 + 2?
```

This tries `11111111111@bot`. The JID is unverified. A successfully completed send request does **not** prove WhatsApp delivered it or that Meta AI replied.

For up to two minutes the bot listens for text messages or text edits from a small list of known Meta AI identifiers and forwards them to the command chat as **possible** replies. Attribution cannot be guaranteed, and messages addressed via other JIDs or encrypted/structured in an unsupported format may not appear. Only one test can be listening at a time. To switch tests before two minutes are up, send `.metacancel`, then send the next command. A late reply from a previous test may still arrive; don't treat the forwarding as reliable request/reply correlation.

## Testing performed

```sh
node --test tests/pairing-site.test.js tests/meta-test.test.js tests/direct-message.test.js tests/kairo-bridge.test.js tests/prompt-phone.test.js
./node_modules/.bin/tsc --noEmit
```

Tests use mock sockets and/or a local HTTP listener. No real database, Render deployment, WhatsApp pairing, or Meta AI response has been tested. Do not assume the two test routes work until you try them with your account.
