# Netlify pairing experiment

Netlify Server support is an experiment. The site only pairs WhatsApp; it does not connect Kairo. Successful packaging or startup does **not** prove that live WhatsApp, Meta AI, or your database works.

## Configure

1. Create a new Netlify project from the Gateway GitHub repository and select the branch containing this fix.
2. Confirm **Base directory** is `studio-bot`, **Build command** is `mkdir -p dist`, and **Publish directory** is `dist`. The repository-root `netlify.toml` defines these values. Netlify uses the committed pnpm lockfile and Node 24.
3. Set `DATABASE_URL` to your NEW, separate PostgreSQL URL in Netlify's environment variables. It must be available to the **Functions** runtime scope (or all scopes); redeploy after editing it. Never paste the URL in chat. The database user needs permission to create `bot_private` and the `auth_entries` table. TLS verification stays enabled; the database certificate must be trusted.
4. Deploy and inspect the **server runtime logs** for `PAIRING SITE ACCESS KEY`. Copy the latest key privately, open the website, and enter the key and your WhatsApp number. Complete WhatsApp's linked-device pairing. The key is regenerated each time an instance starts and anyone who sees it can request a pairing code.

The app derives its session encryption key from `DATABASE_URL` unless `SESSION_ENCRYPTION_KEY` is set separately. Changing the URL (including its password) changes the derived key and can make the saved session unreadable. A separate persistent, securely backed-up 32-byte base64 `SESSION_ENCRYPTION_KEY` is stronger, but adds another environment variable. Do not change keys after pairing without a migration plan.

## WhatsApp test

In a private chat from your linked WhatsApp account, preferably your own "message yourself" chat:

- `.sendmetanum` sends a test to `13135550002@s.whatsapp.net`.
- `.sendmetajid` sends a test to `11111111111@bot`.
- Add text after either command to customize the prompt.
- `.metacancel` stops the current listener before starting the other test.

The bot labels any forwarded message as a **possible** Meta AI reply. A successful send request does not confirm delivery, decryption, or correlation. No real Meta AI test has been completed.

## Important limitations

- Netlify Server is an Early Access feature and must be available on your team. It scales to zero when idle; the bot's outgoing WhatsApp connection has not been verified to prevent this. If the instance stops, it cannot receive WhatsApp messages until restarted. It can also restart or temporarily overlap during deployments, so `max = 1` alone is not a guarantee of single-session safety across deploys.
- The session is stored in PostgreSQL, but the active socket, test listener and site access key are in memory. They reset on instance restart. A restarted instance attempts to reconnect using saved credentials; that behavior has not been tested on Netlify.
- Turn off branch deploys and Deploy Previews that contain real `DATABASE_URL` credentials; each deployment has its own server and might connect simultaneously with the same WhatsApp session. Never run two active instances using the same bot session.
- Logs and pairing codes are sensitive. Never share or publish them. Revoke an exposed access key by restarting the instance, which generates a different one.
