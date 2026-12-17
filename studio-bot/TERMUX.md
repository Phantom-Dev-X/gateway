# Studio Bot in Termux

This runs the existing Studio Bot in the Termux terminal, not on a website. No database URL or pairing-site PIN is required for this mode. The WhatsApp session is stored **locally and unencrypted** in `studio-bot/auth/termux/` inside Termux's private app storage. These files are credentials: don't share or commit them, and don't start two bot processes against the same folder. They are ignored by Git. This is an experimental single-device setup, not a production session store. Termux uninstall/data clear or deleting that folder loses the session; protect any backup like a password. It does not reuse the separate Netlify/PostgreSQL session.

## 1. Install tools

In Termux, check whether you already have Node.js and Git:

```sh
node -v
git --version
```

Node 24 is recommended (at least Node 22.18, below Node 25). If Git or Node is missing, install them in Termux:

```sh
pkg update
pkg install git nodejs-lts
```

`nodejs-lts` and `nodejs` are mutually exclusive packages. If Termux proposes removing a Node version you already use, review the changes before accepting. Do not uninstall the Termux app as a troubleshooting step; that can erase its data. Termux from F-Droid or the official GitHub releases is recommended.

## 2. Get the bot

The clone uses a **new** folder and should not overwrite an existing project. If `~/studio-bot-gateway` already exists, do not remove it; choose another folder name.

```sh
cd ~
git clone --depth 1 --filter=blob:none --sparse https://github.com/Phantom-dev-x/gateway.git studio-bot-gateway
cd studio-bot-gateway
git sparse-checkout set studio-bot
cd studio-bot
npm install --omit=dev --no-package-lock
```

The npm install may show a pnpm package-manager warning; npm is intentional here because pnpm's Android support can vary. npm resolves dependency versions independently of the repository's pnpm lockfile. Native Android/Termux installation has **not** been tested by us; if it fails, copy the error (remove phone numbers and secrets) and ask for help. Keep the project under Termux's home directory, not Android shared storage such as `/sdcard`.

## 3. Start and pair

If another Studio Bot service (such as the Netlify test) is still running on the same WhatsApp account, stop it first to avoid both bots responding to the same command.

```sh
node terminal.js
```

Enter your WhatsApp number including country code, **digits only**, when prompted. Example format (not your actual number): `2348012345678`.

The terminal prints a WhatsApp pairing code. On the **same phone**, switch to WhatsApp and go to **Settings → Linked devices → Link a device → Link with phone number instead**. Enter the code in **WhatsApp**, not in Termux. You may need to authenticate with your phone. Return to Termux and wait for `WhatsApp session connected.` Do not share the code.

On later starts, run `cd ~/studio-bot-gateway/studio-bot` and `node terminal.js` again. If the local session is still linked, it reconnects without asking for a new phone number or pairing code. If WhatsApp says the device is logged out, a new pairing process will be needed; do not delete the local auth directory without understanding that it removes the saved session.

Keep Termux running with an internet connection. Android may stop background apps or restrict battery usage. If the socket disconnects, stop the bot with **Ctrl+C** and start it again. `termux-wake-lock` can help prevent sleep while running, but it doesn't guarantee Android will keep the app alive and it uses battery. Release it with `termux-wake-unlock` when finished.

## 4. Test

In WhatsApp, use your own “message yourself” chat:

```text
.sendmetanum Hello Meta AI
.metacancel
.sendmetajid Hello Meta AI
```

The two commands test the phone-number route and the candidate JID route separately. The bot reports a send attempt, not confirmed delivery. A forwarded message is labelled as a possible Meta AI response; no live Meta AI support has been verified yet. `metacancel` stops one test before starting another. Do not post commands or replies in a group.

Local tests simulate the WhatsApp connection; they do not test an Android phone, real pairing, or Meta AI.
