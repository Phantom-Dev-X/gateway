# Kairo DeepSeek Headless Client (Batch 2)

Talks to chat.deepseek.com directly — **no Chrome in the loop**: creates a session, solves the
DeepSeekHashV1 puzzle, sends your message, and streams the reply (thinking included) live.

## Test it
```
node cli.js "hello from kairo"
```
or chat mode: `node cli.js` then type ( `/new` = fresh chat, `/quit` = exit ).

`config.json` is already filled from your captured logs. If it says the token expired:
open Chrome → log in to DeepSeek → click the bridge's **Copy token** button → paste into `config.json`.

## Tests
```
node --test
```
(puzzle golden vectors + mint-and-solve, and the full client against a mock server.)

## What's next (Batch 3)
Wiring this client into Kairo proper: DeepSeek as a model choice, DeepThink per-request toggle,
per-chat saved sessions, and the 60% context wrap-up with memory handover.
