# Kairo and Studio Bot: experimental Meta AI

This updates the existing Kairo. It does not create another assistant. **Use only
read-only tests until the actual WhatsApp final update has been checked.** The
bridge assumes the decoded `last` update contains the complete answer. That is
not yet confirmed in a live bridge session. No live session has verified that
Meta follows the object-literal output contract either. Offline tests cannot
prove either behavior.

The model picker has **Meta AI (experimental)** in addition to the existing free
API choices. A first request sends current instructions, available tool schemas,
and the latest task. When Kairo can match a reply to the same conversation,
follow-ups send only new user messages or tool results, a short object-literal reminder,
and any changed instructions or tool schemas. They rely on WhatsApp/Meta retaining
prior context; this cannot be guaranteed. If continuity is uncertain after a reset,
provider switch or chat change, Kairo sends current instructions and the current
task again, not completed prior exchanges. When Meta replies invalidly, the single
correction sends a short object-literal reminder, the validation error, the rejected action
names, the current mode and available action names—not the whole prompt. It says
that none of the actions in that response ran, even otherwise-valid ones, and asks
Meta to request still-needed actions again without repeating earlier successful
or user-declined actions. Rejected arguments and file content are not echoed. If context is missing, Meta
should ask rather than guess. When a tool itself fails, Kairo returns a compact failed/rejected/redirected
status with the tool's actual result and repeats the one-object literal requirement; it tells Meta not to
claim success or retry an unchanged call, and preserves a user's rejection. Validate results
and use read-only live tests first. If Kairo rejects a Meta response, a VS Code notification offers
**View received reply**. This opens the exact captured text (capped at 100,000 characters) in a local
unsaved plaintext editor only after you click; it is not added to the chat or persisted in diagnostics.
For object-literal syntax failures, Kairo reports the parser offset and offending Unicode code point when the runtime provides it; it never echoes the reply fragment in that diagnostic. The reply may contain private prompts, code or file contents. The bridge refuses messages over
60,000 bytes rather than silently truncating them.

## Visible messages and questions

Meta may include a user-facing `message` in the same object literal as `actions`.
Kairo validates the whole reply first, then displays that message as ordinary
assistant text before requesting approvals or running tools. It is not a think
block. The prompt forbids prose or Markdown outside the object; if Meta adds it anyway, the parser attempts recovery only when exactly one complete protocol object is present.
Example:

```json
{"status":"needs_results","message":"I will check the project first.","actions":[{"action":"list_files","arguments":{"dir":""}}]}
```

When a necessary detail is missing, Meta can call `ask_question` alone. Kairo
shows its question card and waits for the answer before sending the next message.
A batch containing `ask_question` and any other action is rejected entirely.
As a conservative extra check, a question mark in the visible message alongside
any action other than `ask_question` is rejected too; even a non-question such as
a URL with a question mark can trigger this. This is not a complete language
understanding guarantee: a question phrased without a question mark may not be
detected. Continue reviewing proposed writes and approvals.

Meta must use the offered action names; valid object syntax alone is not enough. In Build
mode, when `write_file` is available, Kairo also advertises `create_file` as an
explicit alias with the same schema. It maps to the existing `write_file`
implementation, so file permissions, approvals, path checks, unsaved-editor
protection and diagnostics still apply. Both `path` and complete `content` are
required; a path-only request is rejected, and the entire action batch is withheld
(including otherwise-valid reads). Empty content is schema-valid and can create
an empty file; review the approval and ensure it is actually intended. Plan and
Teach are read-only, so neither tool name is offered there. Kairo never invents
file content. A correction may fail if Meta forgets context.

Kairo instructs Meta to return one bare JavaScript-style object literal as data,
with `{` first and `}` last, no wrapper or prose. It permits only inert literal
syntax: object and array literals, strings, numbers, booleans, and null—never
variables, calls, operators, spreads, methods, or statements. Kairo parses the
syntax without executing it, converts the resulting data through
`JSON.stringify`/`JSON.parse`, and then applies the existing protocol, tool-schema,
and approval checks. For code/file strings in `content`, `target`, and
`replacement`, prefer a no-interpolation backtick template literal, so quotes and
real line breaks do not need JSON-style escaping. Backslashes still follow
JavaScript template-literal escape rules, so double literal backslashes. Each
request also supplies a unique raw-text marker as fallback when intended file
text itself contains a backtick, interpolation syntax, or awkward backslash
escapes. Kairo reconstructs that exact text before
normal validation; malformed or mismatched blocks are rejected. As a recovery
path, if a reply has harmless surrounding prose, a Markdown fence, parentheses,
or think block, the parser can extract exactly one complete protocol object. It
never repairs malformed data or chooses between multiple valid response objects.
The retry sends a specific validation error and a compact list of offered action
names, not the full prompt. Do not send
secrets, private files or material you do not want Meta to process or retain.

Existing Kairo tool permissions and unsaved-editor safety still apply; a model
reply cannot bypass them. Invalid, partial, unknown or schema-invalid action
batches are rejected before any action is run. When a received final reply is
invalid, Kairo tells you and asks Meta once to correct the object literal, keeping the
current Kairo context and normal approvals. No action from that invalid reply is
run. If the correction is invalid too, Kairo reports the error. There is no
automatic fallback to the free API and no automatic resend after an uncertain
bridge failure, disconnect, timeout or cancellation. For Meta, if the same read
returns the same result twice, Kairo blocks a further identical read and returns
a correction. If it is requested again without new changes, the turn pauses.
A 16-tool-round cap also limits other loops. These limits may pause legitimate
long tasks; review actual results and continue or split the task if needed.
Current tool results take priority over prior WhatsApp history. If a later invalid response follows a successful edit, the error
warns that the earlier edit still exists. Always review the work log and file
before retrying: rejection does not undo successful earlier actions.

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

From the repository root, run:

```powershell
npm run bot
```

Leave that window open. The command starts the terminal bot and its Kairo Meta
bridge on `127.0.0.1:4318`; a previously linked terminal session reconnects,
otherwise follow the pairing prompt. No token needs to be copied. If it cannot
start, check the bot window for the reason (including a port conflict). A custom
`KAIRO_BRIDGE_PORT` must match the VS Code `kairo.metaBridgePort` setting.
`npm run bot -- --check` checks prerequisites without connecting to WhatsApp.
The separate local gateway is not started by this command.

**Security:** this is explicitly token-free local testing, not authentication.
Other programs on this computer can send requests to the fixed Meta AI chat while
the bot runs. The bridge binds only to IPv4 loopback, rejects browser-origin
requests and does not allow the legacy inbox routes in this mode. Never expose
it through a tunnel/proxy or use it on a machine with untrusted local users.
Stop the bot to close the bridge. The older token-protected mode is still
available for people who deliberately start `terminal.js` with the secure env.

## Diagnostic log

Run **Kairo: Open Meta AI diagnostic log** from the VS Code Command Palette. The
file `meta-diagnostics.jsonl` is in VS Code's global extension storage, not the
project folder. By default it contains metadata only: validation categories,
lengths, reply digests and tool/bridge errors, not prompts or response bodies.
A digest can reveal whether a known short message matches. It cannot recover
responses from before diagnostics were enabled.

For a reproducible error, run **Kairo: Start Meta AI detailed diagnostics** and
confirm the warning. For the next 10 minutes (or until **Kairo: Stop Meta AI
detailed diagnostics** or extension restart), Kairo adds the actual prompts and
replies to the same log. A record is capped at 100,000 characters and says when
it is truncated. This may include user requests, thinking text, source code,
filenames, tool results, personal information and secrets present in conversation
or files. HTTP authorization headers are not captured, but secrets in message
content can be. The log is local and never sent automatically: reproduce once,
stop capture, open the log, and review/redact it before sharing. Restarting does
not erase old records. You can remove the log after sharing if desired; rotation
keeps the current file and a previous file around 5 MB. Share the previous file
too if it contains the relevant events. Capture is not proof of what WhatsApp
showed; the logged reply is what the bridge delivered to Kairo.

## Live check: harmless only

1. Open a small disposable workspace with a harmless text file. In Kairo choose
   **Teach** mode and **Meta AI (experimental)**. Avoid private content and
   ensure other Kairo chats are not using the bridge.
2. Ask: `Reply with exactly: ALPHA BRAVO CHARLIE DELTA END-OF-TEST`. Compare
   Kairo's entire answer with the `answer` value in the final object-literal reply in the
   Meta AI WhatsApp chat, including `END-OF-TEST` (Kairo displays the answer,
   not the surrounding object envelope). If there is an error, missing ending, extra/partial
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
