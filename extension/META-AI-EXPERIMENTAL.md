# Kairo and Studio Bot: experimental Meta AI

This updates the existing Kairo. It does not create another assistant. **Use only
read-only tests until the actual WhatsApp final update has been checked.** The
bridge assumes the decoded `last` update contains the complete answer. That is
not yet confirmed in a live bridge session. Offline tests cannot prove it.

The model picker has **Meta AI (experimental)** in addition to the existing free
API choices. The first request sends current instructions and available tool
schemas. Subsequent requests send the latest request or complete latest tool
exchange plus short format/safety reminders. A failed older request is not
re-sent alongside a new unrelated message; an explicit Continue keeps the
current task. Meta can still misunderstand or produce unwanted actions, so
review its output and approvals; these instructions cannot guarantee behavior. Kairo resends changed instructions or tool schemas and
re-primes on chat switches, uncertain delivery or history discontinuity.
WhatsApp history may be unrelated, incomplete, reset or unavailable; Meta may
forget it and Kairo cannot detect that reliably. Kairo keeps its own history.
If WhatsApp history was cleared, or Meta seems confused, run **Kairo: Refresh
Meta AI instructions** before the next request; this does not clear any chat. Kairo may omit
older messages, and tells you this. A request too large for the bridge is refused,
not silently shortened. Do not send passwords, tokens or private material you
do not want Meta to process or retain.

Existing Kairo tool permissions and unsaved-editor safety still apply; a model
reply cannot bypass them. Invalid, partial, unknown or schema-invalid action
batches are rejected before any action is run. When a received final reply is
invalid, Kairo tells you and asks Meta once to correct the JSON, keeping the
current Kairo context and normal approvals. No action from that invalid reply is
run. If the correction is invalid too, Kairo reports the error. There is no
automatic fallback to the free API and no automatic resend after an uncertain
bridge failure, disconnect, timeout or cancellation.

Kairo does not automatically clear your WhatsApp chat or reset Meta's copy of
it. Clearing the visible chat and deleting Meta's copy are different operations;
consult WhatsApp's documentation before choosing either. The format retry does
not assume deleting visible messages resets the assistant's context.
Automatic second opinions, staged plan execution with Meta, and image analysis
with Meta are not supported yet. Do not assume this is ready for real edits.
The local gateway is still needed for Kairo's other features; switching models
does not replace it.

## Setup on your computer (Windows PowerShell)

Apply the Stage 3 patch on top of the Stage 2 version only after `git apply
--check` succeeds; don't reset or overwrite local work. Install the accompanying
VSIX with **Extensions → … → Install from VSIX** and reload VS Code. Start your
normal local gateway as needed. Use Node 22.18–24 for Studio Bot, and pair it
normally. If dependencies were not installed after Stage 2, from `studio-bot`
run `pnpm install --prod --frozen-lockfile`.

In the same PowerShell window in `studio-bot`, create a local bridge token and
copy it to your clipboard (don't send it in chat or commit it):

```powershell
$env:KAIRO_BRIDGE_ENABLED = 'true'
$env:KAIRO_BRIDGE_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
$env:KAIRO_BRIDGE_TOKEN | Set-Clipboard
node terminal.js
```

In VS Code, run **Kairo: Set Meta AI bridge token** from the Command Palette
and paste the token. VS Code stores it in Secret Storage, not project settings.
Clear your clipboard afterwards. Keep that PowerShell window running. When you
restart it with a newly generated token you must update Kairo's token as well.
Default port is `4318` on loopback; if you set `KAIRO_BRIDGE_PORT`, match it in
the application-level `kairo.metaBridgePort` setting. Do not expose the bridge
on the internet or share its bearer token.

## Diagnostic log

Use **Kairo: Open Meta AI diagnostic log** in the VS Code Command Palette, then
save/share the file if needed after reviewing it. Kairo records reply shape,
trimmed byte count and SHA-256 digest, validation category, and bridge/tool error
categories. It does not intentionally log prompts, response bodies, tool arguments,
file names, phone numbers or tokens. A hash can reveal whether a known short
message matches; share only if comfortable. The log is limited to about 1 MB plus
one rotated previous file. The command opens the current file, which contains
only events recorded after this version was installed. It cannot identify earlier
errors. No content is sent anywhere automatically.

## Live check: harmless only

1. Open a small disposable workspace with a harmless text file. In Kairo choose
   **Teach** mode and **Meta AI (experimental)**. Avoid private content and
   ensure other Kairo chats are not using the bridge.
2. Ask: `Reply with exactly: ALPHA BRAVO CHARLIE DELTA END-OF-TEST`. Compare
   Kairo's entire answer with the `answer` value in the final JSON reply in the
   Meta AI WhatsApp chat, including `END-OF-TEST` (Kairo displays the answer,
   not the surrounding JSON envelope). If there is an error, missing ending, extra/partial
   result, or mismatched response, stop. A valid reply can still be wrong; this
   only checks one short example, not all future messages.
3. Ask Kairo to list the files in this disposable workspace, without editing
   anything. Check the tool result and final answer. Again, stop on unexpected
   output. Do not approve edits or commands during this test.
4. Report what you observed without sharing tokens, phone numbers, private
   content or diagnostics. A longer-answer comparison and edit-safety live test
   remain necessary before using Meta for changes.

The bridge handles one request at a time. If it times out, disconnects or you
cancel, delivery may already have occurred; it will not resend automatically.
Inspect WhatsApp before deciding what to do next. The manual `.sendmetareal`
command is a separate test and may display partial edited updates.

## Local tests

From `extension`: `node --test tests/meta-bridge.test.cjs` and `pnpm test`.
From `studio-bot` with supported Node: `pnpm run test:meta-native`. These use
simulated replies; they do not contact WhatsApp or prove live final-update behavior.
