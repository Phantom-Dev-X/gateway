# Agent intelligence upgrade (extension 0.8.0)

Why the extension felt "dumb" next to Roo Code / Claude Code on the **same gateway and the same models**, and what changed.

## The root causes

| Symptom | Cause | Fix |
|---|---|---|
| Endless `read_file` / `search_files`, slow | ~350-token system prompt with no workflow, no stop condition, and no project overview, so the model had to rediscover the project every time | New structured prompt (`extension/src/prompts.ts`): workflow, tool-choice guide, efficiency budget, stop rule, plus an `<environment>` block with the OS, shell, open tabs and a depth-2 project tree |
| Wrong tool / wrong params (e.g. `read_file` on a folder) | Tool descriptions were one-liners, **and the gateway truncated them to 160 chars (120 on Groq)** | Rewritten tool descriptions (`extension/src/toolDefs.ts`) covering when to use each tool, when not to, and an example call. The extension sends `gateway_preserve_prompt: true`, so the gateway no longer truncates them |
| Gets "lost" on follow-up turns | **The gateway cut every system prompt over 2,200 chars down to 1,800 chars after turn 2**, and injected a note telling the model to call a `set_mode` tool that doesn't exist | Skipped for clients that send `gateway_preserve_prompt`. For other clients, the `set_mode` note now appears only if that tool really exists |
| Bad examples in history | The gateway rewrote old `write_file` calls to `{file_path, archived_id, note}`, which is not a valid shape, and models copied it | Archived calls keep their original argument names |
| No streamed thinking | The extension ignored `reasoning` / `reasoning_content` / `reasoning_details` / `<think>` content, and the gateway never asked providers to return reasoning | The extension streams thoughts to a collapsible "Thinking…" block. The gateway, when `gateway_reasoning: true`, asks Groq-Qwen, OpenRouter and Gemini (compat and REST) for reasoning, and retries without those params if a provider rejects them |
| Gemini 3 tool loops failing or degraded | Thought signatures (`extra_content.google.thought_signature`) were dropped; the REST path used a "skip validator" placeholder | The extension keeps `extra_content`. The gateway also caches it and restores it for any client that drops it, and the REST adapter maps signatures both ways |
| Edits fail on Windows | Files with CRLF line endings never matched the model's LF `target` | `edit_file` matches in the file's own line-ending style |

## Mandatory "thought + response" on every turn
Every response, including responses that only call tools, must start with a structured thinking block:
```
<think>
Goal: …   Known: …   Missing: …   Next: …
</think>
response and/or tool calls
```
- The system prompt makes this a hard rule. It applies even to models with built-in reasoning, and the fixed Goal/Known/Missing/Next template keeps weak models from writing empty "let me check" thoughts.
- **Recency reminder:** each outgoing request ends with a short `<system-reminder>` asking for the block. Instructions at the end of the context are followed much more reliably than ones buried in the system prompt (Claude Code uses the same technique). The reminder is never saved to history.
- **Self-correction:** if a response comes back with no thinking at all, the next request's reminder says the model skipped it and must start with `<think>`.
- **UI:** native reasoning and `<think>` text stream into ONE live "Thinking…" block, which collapses to "Thought for Ns". The answer appears below it. The gateway's model label is held back until the answer starts, so it never splits the thoughts.

## Tool robustness (helps weak models a lot)
- `read_file` on a directory returns the directory listing with a correction instead of a dead end. `list_files` on a file says to use `read_file`.
- A missing path gets "Did you mean: src/app.js?" suggestions.
- Small files (≤400 lines) are read whole. Longer files return 250 lines plus an **outline** of functions and classes with line numbers.
- Tool names models make up (`cat`, `grep`, `str_replace`, `bash`, `functions.read_file`, …) are mapped to the real tools. Parameter aliases (`file_path`, `old_str`/`new_str`, `pattern`, `include`, `cmd`, …) and numbers sent as strings are fixed.
- Paths like `/src/x`, `./src/x` and `<workspace-name>/src/x` are resolved.
- Bad JSON gets repaired (code fences, trailing commas). Missing parameters return the list of valid parameters plus an example.
- `edit_file` strips pasted `12\t` line-number prefixes. When whitespace differs, it reports where the near-match is and the exact text to copy.
- `search_files` supports regex, case sensitivity, a `dir` filter and brace globs, groups results by file, and skips lockfiles and minified files.
- An identical repeated read in the same task returns a short "unchanged, see above" note.
- Read-only modes (Plan, final review) no longer offer edit and shell tools at all.

## Compatibility
- Other gateway clients (Claude Code, OpenCode, Roo Code) work as before. The new behaviour only turns on when a client sends `gateway_preserve_prompt` / `gateway_reasoning`.
- Reasoning params are added only where each provider documents them. A 400 or 422 caused by them triggers one retry without them.
- Prompt size is about 1.5k tokens, including the environment block, which is still reasonable for small-TPM free tiers.

## Tests
- `tests/agent-prompting.test.js` (gateway): token saver opt-out, reasoning params plus retry, Gemini thought and signature round-trip, extras cache, and an end-to-end route test.
- `extension/tests/agent-intelligence.test.cjs`: think-tag splitting, reasoning fields, streaming parse, every tool repair above, and the prompt contents.
