# Experimental Meta AI test

This is an experimental unofficial WhatsApp client. Local tests use a mocked socket;
real delivery, replies and deployment are not guaranteed. Unofficial automation
may put the WhatsApp account at risk. Never share `auth/`, pairing codes, message
secrets, raw logs or credentials.

## Local test

After stopping the bot, install again so the patched dependency is used:

```sh
npm install --omit=dev --no-package-lock
node terminal.js
```

From your WhatsApp **self chat**, send one command:

```text
.sendmetareal Hello from Studio Bot
```

This sends to `867051314767696@bot`, observed in the owner's real Meta AI chat.
The response "Send request completed" means only that the send call completed;
check the Meta AI chat for delivery and allow up to two minutes for a possible
reply to be forwarded. The bot labels forwarded messages as unverified; they may
belong to a different request and can arrive as multiple partial updates. End
the test window using `.metacancel`. Do not repeat an ambiguous send blindly.

The older `.sendmetajid` and `.sendmetanum` routes are retained for comparison;
those addresses were not demonstrated to deliver to the real chat. `.msg` can
also target a JID, but does not enable reply forwarding. Commands typed in native
bot chats are ignored by Studio Bot; use the self chat instead.

The existing address diagnostics are disabled by default. On PowerShell they
can be enabled temporarily before launching with `$env:STUDIO_META_DIAGNOSTICS='1'`;
remove the environment variable afterwards with `Remove-Item Env:STUDIO_META_DIAGNOSTICS`.
They include identifiers from chats, so redact personal information before sharing.

## Implementation and verification

`vendor/whiskeysockets-baileys-7.2.0.tgz` is the MIT-licensed Baileys 7.2.0
npm release with an experimental patch. The original npm archive's SHA-256 is
`ee51585bfbf8bc66e9993b0cea4c4637b901a0c5c66dab389aa6b8b82734ec5e`.
The full source changes against that package are in
`vendor/baileys-meta-7.2.0.patch`; the upstream license is inside the archive.
The approach to native bot routing and persona was informed by the unmerged
[Baileys PR #2857](https://github.com/WhiskeySockets/Baileys/pull/2857).
It directly includes bot JIDs in recipient/session lookup, prepares the Meta AI
message secret and persona, fixes linked-device bot chat IDs and sender receipt
addressing, and uses Baileys 7.2.0's existing `msmsg` decryption and secret store.
The package's preinstall engine check is omitted; this app already declares a
stricter Node engine requirement. The secret store persists message secrets in
the app's configured auth storage; protect that storage as credentials.

Run offline socket and command simulations using `npm run test:meta-native`.
These simulations exercise message creation, session lookup, encryption routing,
a synthetic authenticated `msmsg`, and reply forwarding. They do not establish
that WhatsApp accepts the protocol or that Meta AI replies to a real account.
Manual phone/PC and web-host deployment testing are still required.
