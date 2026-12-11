# Kairo — staged roadmap

## 0.16.42 — clearer staged-plan finalization
- Plan validation distinguishes an invalid group, an empty prompt, an overlength prompt, malformed JSON and invalid file lists. Exactly 10,000 prompt characters are accepted; no generated operations are silently trimmed or dropped.
- On a model-generated validation failure, finalization asks for one corrected complete plan with the specific error. No stage or tool runs during this correction. If it still fails, is blocked, or stops, the original draft remains available. Direct Supabase stage execution is still unsupported; the existing Build-mode handoff remains.

## 0.16.41 — evidence-aware second opinions
- Manual and Plan-mode reviewers receive a small, bounded subset of Supabase function signatures read in the current request, when available, not function bodies, database rows, arbitrary query results or workspace file reads. Metadata can be stale or incomplete; a signature does not prove how a function is called. No extra read or database change is performed for the reviewer.
- Review prompts distinguish evidence from assumptions, preserve user requirements and request source citations. Findings can include model-reported evidence; the UI labels it as unverified. A clean verdict remains limited-context advice, not proof.
- Feedback to Kairo asks it to verify each finding as valid, invalid or unverified before revising either a plan or a proposed change. Existing approval behavior and after-turn Build reviews are preserved. These are model instructions, not a guarantee of correct classification.

## 0.16.40 — evidence-based Plan mode and Supabase guidance
- For requested fixes, Plan mode is prompted to call the draft-plan tool when it has enough evidence, instead of ending with a long explanation or an offer to write the plan later. An outgoing Plan-mode reminder reinforces this without forcing a plan, blocking ordinary answers, or preventing questions about missing evidence or decisions.
- Connected Supabase read-only discovery guidance emphasizes exact table and function definitions, trigger conditions, update paths, RLS and authorization; avoid guessing causes or removing access controls. Database-only drafts can name verified objects without invented file paths.
- Draft cards explain that direct Supabase tools are unavailable to staged executors and that database changes need normal Build mode and configured approvals. The finalizer is instructed not to silently omit database changes or substitute shell commands; a model-reported BLOCKED result is shown while preserving the draft. This is prompt guidance, not a guarantee that a model will comply.

## 0.16.39 — after-turn second opinion and Windows pnpm
- Build turns get one independent advisory review after completion, in the background, using bounded context about the goal, assistant explanations, requested steps and recorded outcomes. It does not approve changes or prevent actions that already ran. Normal approvals and the manual pre-change review button stay; Plan-mode finalized-plan review is unchanged. Read outputs and sensitive-file contents are omitted; redaction is best-effort and context can be incomplete.
- Review results are kept with their chat and turn; an interrupted or malformed response is not reported as a clean verdict. A concise full-context retry replaces the old attempt to infer a verdict from incomplete notes.
- On Windows only, a standalone `pnpm run build` uses cmd.exe and the native pnpm launcher rather than Git Bash's shell shim. Other shell commands are unchanged, no failed build is rerun automatically, and this workaround still needs testing in a real Windows VS Code environment.

The source of truth for the UI is `uploads/agent-workbench-chat.html` (Kairo concept). The full requirements are in the user's
"KAIRO — Final UI & Agent Feature Requirements" brief. Each stage is shippable on its own, and its tests pass before the next stage starts.

| # | Stage | Status |
|---|-------|--------|
| 1 | New extension architecture + Kairo UI | ✅ done (0.9.0) |
| 2 | Workspace intelligence (consented map, export, reuse, background refresh) | ✅ done (0.11.0) |
| 3 | Workspace-wide change history (AI + human, sessions, checkpoints, Changes view, diff UI) | ✅ done (0.10.0) |
| 4 | AI-accessible diffs + protection of human changes | ✅ done (0.10.0; unreviewed filter + plan self-check in 0.12.0) |
| 5 | Reliability & insight (retry/resume, task history, tokens/cost, code references) | ✅ done (0.12.0) |
| 6 | Code indexing (file / block / symbol indexes, fast search) | ✅ done (0.13.0) |


---

## Stage 1: Architecture + Kairo UI — ✅ done (0.9.0)
**Goal:** delete the old monolithic extension code and rebuild it as Kairo, with a clear folder structure. The UI matches the concept HTML, and every existing agent feature is kept.

Structure (`extension/src`):
```
extension.ts                 activation only: wires host services together
shared/                      code used by BOTH the extension host and the webview
  protocol.ts                every host⇄webview message + chat/tool types (single source of truth)
  models.ts                  model list (Optus, Sonnet, Haiku) → gateway groups
host/                        VS Code side
  config.ts                  typed settings + permission policy
  paths.ts                   workspace path safety
  chatStore.ts               saved conversations
  KairoViewProvider.ts       webview lifecycle + message routing
  webviewHtml.ts             HTML shell (layout of the concept)
  attachments.ts             active file / dropped file / image attachments
gateway/                     talking to the local gateway
  client.ts, reasoning.ts
agent/                       the agent
  loop.ts                    conversation turns, tool execution, approvals
  prompts.ts                 system prompt
  plan.ts                    plan parsing (draft → stages)
  stageCheckpoint.ts         per-stage undo
tools/                       tools the AI can call
  definitions.ts             schemas + argument repair
  index.ts                   executor
  shell.ts                   streaming terminal + risk detection
webview/                     the Kairo UI (browser side)
  main.ts                    bootstrap + message router
  core/                      bridge, dom helpers, icons, markdown, state, toast
  chat/                      transcript, messages, worklog/working notes, composer
  cards/                     question, terminal, approval, plan proposal, plan draft, workspace map
  views/                     router + stages, execution, settings, history, changes
  styles/                    tokens, shell, chat, cards, views (bundled into media/main.css)
```
Deliverables:
- Kairo branding:
  - extension id `kairo`;
  - settings `kairo.*`;
  - commands `Kairo: …`.
- Shell from the concept:
  - title bar (history, settings, more);
  - workspace bar (folder, git branch, "Files & diffs");
  - Build | Plan switch;
  - model picker in order **Optus, Sonnet, Haiku**;
  - context line;
  - "New session" button.
- Conversation:
  - every new chat starts with a friendly Kairo introduction;
  - user messages on the right, Kairo on the left;
  - animated thinking indicator;
  - live worklog of activities (collapsible);
  - "working notes" card for visible thinking;
  - streaming markdown answers with the model in use shown on each reply.
- Cards:
  - question card: options plus a custom answer, and the question and answer are kept in history;
  - terminal approval card: **Run once / Reject**, then the output **streamed live** with the exit code;
  - read approval card;
  - Build-mode plan proposal card.
- Plan mode in the exact sequence:
  1. Activities.
  2. **Overview** of findings.
  3. **Draft plan**.
  4. **Finalize Plan**.
  5. Stages view with a **per-stage model picker**.
  6. **Approve Plan**.
  7. Execution view: overall %, per-stage progress, current activity, completed tasks, errors, Stop and Resume.
- Settings view with independent permissions:
  - auto-approve **file reads** (default on);
  - auto-approve **file edits** (default off);
  - auto-approve **terminal commands** (default off);
  - **always confirm destructive actions** (default on): risky commands such as `rm -rf`, `git reset --hard`, force push or `curl | sh` always ask, even with auto-approve on.
- History view (saved conversations), toast notifications, Stop button.
- All existing tests ported to the new paths, plus new tests for the permission policy and the terminal.

## Stage 2: Workspace intelligence — ✅ done (0.11.0)
- **Consent first.** A new chat's welcome card offers **Analyze workspace / Not now**. Nothing is scanned until the user presses Analyze (or runs *Kairo: Analyze Workspace*).
- **Real progress.** Five phases reported by the host: folders → entry points → APIs and services → scripts and checks → writing the guide.
- **Facts are local, the overview is optional** (`extension/src/workspace/`):
  - `files.ts`: the shared workspace walker (skip dirs, `.gitignore`, binary filter). Stage 6 indexing reuses it.
  - `scanner.ts`: folders and feature areas, packages/manifests, tech stack, entry points (manifest `main`/`bin`/VS Code `main`, server listen calls, framework conventions), HTTP routes (Express/Fastify/Koa/Flask/FastAPI/Next; comments stripped first), services, scripts, verify commands (test/compile/lint), conventions. A structural fingerprint ignores content-only edits.
  - `mapWriter.ts`: an optional AI overview (Haiku, JSON-only, 60 s timeout). It is validated: folders that don't exist are dropped. Also renders the Markdown map, a compact (≤5,000 chars) prompt version and per-section lookup.
- **Saved and reused** (`host/workspaceMap.ts`): `map.json` + `workspace-map.md` in VS Code workspace storage (`<storage>/kairo-map/`), never in the repo. Every chat gets the compact map in its system prompt; the `workspace_map` tool returns the full map or one section. Without a map, the tool tells the AI not to scan the whole workspace unless asked.
- **Background refresh.** A file watcher (creates/deletes, manifest and code edits) waits for 30 s of quiet, refreshes at most every 2 min, and only reports when the structure actually changed ("Workspace map updated in the background"). The AI overview is rewritten in the background only on top-level changes, at most every 30 min. The setting is `kairo.workspaceMap.autoRefresh`.
- **UI.** Card states: not mapped / mapping / ready (4 result tiles open the map) / saved ("I already have a saved map…"). Also **Export workspace map (.md)** (save dialog), **Update map**, More menu → *Workspace map*, and the commands *Analyze Workspace*, *Export Workspace Map*, *Forget Workspace Map*.
- **Prompt.** Short replies (A, B, 2, yes, ok, thanks…) never start an analysis or a long tool run. Kairo says in one line what it is about to do before long operations.
- **Tests.** `tests/workspace-map.test.cjs` (8 tests) covers the scanner, fingerprint, comment stripping, overview validation, rendering, the service lifecycle (save → reload → tool → forget), no-AI fallback and background-refresh semantics.

## 0.10.0 — what shipped (stages 3–5 + the "turns" request)
- **Store** (`extension/src/store/`), in VS Code workspace storage (`<storage>/kairo-history/`, not inside the repo):
  - `blobStore`: content-addressed (sha256), gzip snapshots;
  - `changeStore`: an append-only change log (AI / human / restore / external, with chat, request, task and time) and checkpoints;
  - `searchIndex`: an in-memory BM25 index (identifier splitting, prefix matches) over change records, chat messages and archive segments;
  - `archiveStore`: archived conversation segments (full text in blobs plus an extractive summary);
  - `diff`: side-by-side rows and unified diffs (`diff@8`).
- **Recording:**
  - every Kairo write reports exact before/after bytes;
  - editor saves are recorded (`kairo.history.recordHumanEdits`), and consecutive saves of a file merge into one record;
  - files a terminal command touched are recorded through a watcher;
  - untracked disk edits are detected as drift and recorded as "external" before a restore overwrites them.
- **Requests (turns):** each request gets a "before" and an "after" checkpoint.
  - Rewind to before/after any request: **chat and files**, **chat only** or **files only**.
  - Files return to the exact bytes of that moment, including created and deleted files.
  - Your later edits are listed and can be kept ("Keep my edits").
  - Every restore can be undone.
  - Rewound requests go to the archive and stay searchable.
- **Retention:** checkpoints beyond `kairo.history.maxCheckpoints` / `maxDays` / `maxStorageMB` are *sealed*.
  - Sealed checkpoints are no longer restorable, and their blobs are freed.
  - Completed tasks become sealable an hour after "Task done".
  - "Clear undo history" seals everything.
- **AI tools:** `list_changes`, `get_diff` (per file, change ids, request, workspace, `human_since_ai`), `undo_changes` (approval-gated like edits) and `recall_history` (archive plus other chats).
- **Protection:**
  - `write_file` refuses to overwrite a file the model has not read, or one that changed since it read it;
  - `edit_file` applies to the current content and tells the model the file changed;
  - reverts skip files that were edited again later.
- **Long chats:** before each request, when the conversation passes `kairo.archive.thresholdTokens` (default: half the model's context window), the oldest requests are archived (the last 3 are kept). The system prompt then lists the archive segments for `recall_history`.
- **End of turn:** "Is this task done?" (`kairo.askTaskComplete`). "Yes" marks the chat complete and starts a new chat with a carried-over summary.
- **Messages:** one-tap copy on user and Kairo messages, plus a rewind menu on each request.
- **Tokens:** a per-response and per-chat usage label with context fill, and a Token usage view.
  - Remaining tokens today come from the gateway, per provider (summed over keys) and per tier.
  - Values are provider-reported where possible, or budgets set with `PUT /api/usage/budgets/:provider`.
- **Gateway:**
  - `src/utils/usageLedger.js` records usage per provider and key, with rate-limit headers;
  - `GET /api/usage`;
  - `X-Gateway-Context-Window` / `X-Gateway-Model` headers.
- **Not yet:**
  - an "unreviewed" filter;
  - the post-task plan-vs-diff self-check;
  - cost (the gateway's providers are free tiers);
  - a usage panel in the gateway dashboard;
  - symbol/semantic workspace indexes (stage 6 proper).

## Stage 3: Workspace-wide change history
- Persistent store in `.kairo/history/`:
  - an index plus content-addressed snapshots, so original and modified versions are kept;
  - survives restarts and new chats.
- AI changes: every write is recorded with request id, chat id, task text, model and time, and **grouped by request**.
- Human changes:
  - `onDidSaveTextDocument` records saves in the background, without blocking the save;
  - a `FileSystemWatcher` catches changes made by other tools (git, formatters, scripts), marked "external".
- Grouping into editing sessions:
  - consecutive saves by the same source merge into one session when they are close in time (idle gap of 10 minutes or less) and small (each save changes 40 lines or fewer);
  - the diff compares the state before the session with the latest save;
  - a session can span multiple files;
  - human, AI and external changes are never merged with each other;
  - two AI requests are never merged;
  - large or unrelated changes start a new entry;
  - checkpoints are kept, so earlier versions stay restorable.
- **Changes view** (concept "Changed files"):
  - AI requests grouped (click a request to see its files);
  - human sessions;
  - a filter for "unreviewed";
  - date, time, path, source and task on each entry.
- **Diff view**: side by side and unified, with additions, deletions, modified hunks and file path, plus "Open in VS Code diff".
- **Restore checkpoint** for a file or a whole group, which itself is recorded as a change. A "Review changes since last checkpoint" action.

## Stage 4: AI-accessible diffs + human change protection
- New tools:
  - `list_changes` (workspace-wide, filter by source, file, task or time);
  - `get_file_diff` (file, from/to checkpoint);
  - `get_task_changes` (request id);
  - `changes_since_my_last_edit` (human/external edits since Kairo's last operation).
- A "Kairo is reviewing changes" activity card whenever the AI requests diffs.
- **Protection:**
  - before any edit, Kairo compares the file to the version it last read (hash);
  - if the user changed it, the edit is blocked;
  - Kairo receives the human diff and must re-read and merge;
  - on a real conflict it asks the user with a question card;
  - human changes are never silently discarded.
- Post-task self-check: Kairo compares its actual diff against the plan, flags unexpected modifications and suggests corrections.

**0.12.0:**
- **Unreviewed filter** in Changes: only Kairo's changes need review. Opening a diff or **Mark reviewed** (per request, or *Mark all reviewed*) marks them; a dot shows unreviewed files. Persisted in the change log (`rv` lines).
- **Plan check** after a request that followed an approved editing plan: the recorded changes (change history since the request's checkpoint) are compared with the plan's files. Planned-but-unchanged files and changes outside the plan (e.g. by a command) are shown on a card; your own edits are listed but never flagged. If the check fails, Kairo gets one hidden follow-up to finish, explain or undo (`agent/selfCheck.ts`).

## Stage 5: Reliability & insight — ✅ done (0.12.0)
- Retry a failed operation; resume an interrupted task or plan.
- Task history across conversations, with completed, running, failed and pending states.
- Code references (`path:line`) become clickable chips that open the file. Selected files and attachments are shown in the conversation.
- Token usage and estimated cost per reply and per chat, when the gateway reports usage.

**Done in 0.12.0:**
- **Continue (retry/resume).** A failed, stopped or interrupted request (VS Code closed mid-request) shows **Continue**. It starts a new request of kind `resume` (its own rewind point) that continues the same conversation: unanswered tool calls are closed, a short "the user pressed Continue" note is added, and the accepted plan's files stay editable. Paused plans keep their own Resume.
- **Task history** with states: running, pending (plan decision, paused stage, stopped or interrupted), failed, done (marked complete), open. Filters by state; each task shows requests, files changed, tokens, cost and the last request.
- **Tokens (Roo Code style).** Only what the chat used: a compact header above the conversation (↑ input, ↓ output, cache reads, context fill, cost) that expands to details; per-request totals under each reply; a Token usage view by request and by model. No provider "remaining" quota, because providers don't report it reliably.
- **Cost** only when known: reported by the provider (OpenRouter `usage.cost`) or computed from `kairo.usage.prices` (USD per 1M tokens, matched against the model label). Otherwise no cost is shown.
- **Gateway dashboard → Usage tab:** tokens used today (total, input, output, requests, estimated share), by intelligence group, top models and by provider/key, including keys removed since.

## Stage 6: Code indexing — ✅ done (0.13.0)
- File index, block/symbol index (functions, classes, components, routes), and per-file summary index, kept up to date incrementally.
- Fast search tools:
  - find a file by fuzzy name;
  - find a symbol or block;
  - semantic summary search;
  - ranked results with exact line ranges.

**Done in 0.13.0** (in the extension, where the files are; the gateway stays a router):
- **One in-memory code index per workspace** (`src/codeindex/`, served by `host/codeIndex.ts`). It is built in the background at startup with the shared walker (skip dirs, `.gitignore`, binary/lockfile/minified filters), with a 128 MB text budget. Files over the budget are still indexed and are read from disk when searched. Updates are incremental: Kairo's own writes re-index the file at once, file-watcher events are applied in batches, and pending events are flushed before every search.
- **Symbol index** (`symbols.ts`): functions, classes, methods with their container, interfaces/types/enums/structs/traits, Express and Python routes, and Markdown sections, each with an exact start–end line range and a joined multi-line signature. Covers JS/TS, Python, Go, Rust, Java/Kotlin/C#/Swift/Dart/Scala, C/C++, Ruby, PHP and Markdown. Body lines are skipped (locals and nested helpers don't flood results), but any line at or above the header's indentation is checked again, so one miscounted brace can't hide the rest of a file.
- **Block index** (`chunks.ts` + `lexical.ts`): one chunk per top-level symbol, including its doc comment and decorators. Big classes are split per member, and code outside symbols goes into blank-line-aligned windows. BM25 runs over identifiers: whole names plus their camelCase/snake_case parts, so "rate limit" finds `rateLimit` and `rate_limit`. Path and symbol names get extra weight.
- **Snippet matching** (`match.ts`): pasted multi-line code matches regardless of indentation and spacing. A changed snippet returns the closest block, scored by token similarity per line, with its current text.
- **Tools:**
  - `search_files` is answered from memory and labels each hit with its enclosing function. It falls back from exact → whitespace-insensitive → closest block → all-words. A miss suggests similar definitions and related code.
  - `find_symbol` (new) finds definitions by name, prefix, camel initials, `Class.method`, route (`GET /api/x`, tolerating a mount prefix) or file name. For a clear match it returns the code.
  - `search_code` (new) gives ranked blocks for descriptive words.
  - `edit_file`, when the target is not found, shows the closest block, or the other file the text is in.
  - `read_file` outlines long files from real symbol ranges.
- **Summary index:** not built as a separate index. The saved workspace map (Stage 2) covers areas, entry points and APIs, and `search_code` covers "where is the code that does X" through identifiers, comments and strings. Embeddings were left out on purpose: they need a model call per chunk and a vector store, go stale on every edit, and are weaker than lexical search for exact identifiers.
- Measured on a 4,650-file / 55 MB test tree: background build ≈ 5.7 s; exact / regex / whitespace search 35–55 ms; closest-block search ≈ 200 ms; symbol lookup 30–50 ms; ranked block search ≈ 20 ms; re-indexing a changed file ≈ 30 ms. On this repo (137 files): build ≈ 0.3 s, queries 1–15 ms.
- Palette: **Kairo: Rebuild Code Index** (also reports files, symbols, chunks and memory).

**0.14.0 — code in one call + ripgrep:**
- `search_files` takes `before` / `after` (or `context`), and `expand: "function" | "class" | "file"`. Overlapping blocks in a file are merged, and each block names its function and the matched lines. `dir` can be a single file.
- `read_file` takes `symbol` (name or `Class.method`, including its doc comment and decorators), `start_line` + `before`/`after`, `start_line` + `expand`, or `expand: "file"`. Output is budgeted at about 50k characters, and a cut gives the exact `start_line` to continue from (any interval can be requested).
- Without the index (it is still building, or unavailable), search uses VS Code's bundled ripgrep (old and new package layouts, then PATH) with `--no-require-git`, so `.gitignore` applies even outside git, plus Kairo's skip folders, lockfiles and minified files. Regex features ripgrep lacks (look-around) fall back to the Node walk, which now also matches pasted multi-line snippets.
- Measured: ripgrep is on par with the in-memory index for plain text (≈45 ms vs ≈50 ms on 4,650 files). The index stays the main path because only it does symbols, whitespace-insensitive/closest-block matching and ranked search.

## 0.15.0 — prompting from agent research + project rules (+ gateway: direct NVIDIA Build models)
- **System prompt rewritten** (`extension/src/agent/prompts.ts`) from published agent-prompting guidance (Anthropic's prompting best practices, "Effective context engineering for AI agents", the "think" tool study; OpenAI's GPT-5 / GPT-5.1 / Codex prompting guides):
  - **Understanding the codebase** is now its own step: find the definition, every caller (before changing a function, type, export, route, config key or format), a neighbouring file whose conventions to match, and the check that covers the area. Claims must come from code that was read.
  - **Context gathering** has an early-stop rule ("stop when you can name the exact files and lines and what depends on them") next to the existing reading budget, so the agent neither guesses nor browses forever.
  - **Thinking** template asks for what "done" looks like and where each fact came from, and requires re-checking every tool result against the plan (the biggest gain in the "think" study), a cause list when debugging, and the impact of each edit. Still adaptive (native reasoning is not repeated) and uncapped.
  - **Verification and self-review**: the narrowest runnable check, fix-and-rerun, never weaken tests, then a review of `get_diff "this_request"` against a short rubric.
  - **Judgment**: persistence ("keep going until resolved"); cheap-to-fix ambiguity → assume, proceed, state it; costly → ask. Scope: do what was asked, mention extras.
  - One canonical **example** of a good trajectory (and the bad one) instead of more rules; calmer wording except for the rules the extension depends on; per-turn data (project rules, environment, map) after the stable instructions.
  - Size: about 3k tokens in Build mode (was about 2.1k).
- **Project rules** (`agent/projectRules.ts`): `.kairo/rules.md`, `.kairo/rules/*.md`, `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursorrules`, `.clinerules`, `.roorules` and `.windsurfrules` at the workspace root are put in the prompt as `<project_rules>`. Identical copies are included once, the total is capped at 6,000 characters (a cut file says where to read the rest), and the result is cached by file mtime.
- **Environment** now includes the git branch and uncommitted files (up to 15), so "the bug I just introduced" points somewhere.
- **Gateway — NVIDIA Build:** NVIDIA keys were accepted but no group entry used `providerId: 'nvidia'` (the Nemotron entries ran through OpenRouter and Kilo), so the keys never served a request. Each group now has an NVIDIA main/backup pair with IDs from NVIDIA's live catalog (OPUS: Nemotron 3 Ultra 550B / Kimi K3.1 Pro; SONNET: Nemotron 3.5 Super VL 120B / GLM-5.3 Flash; HAIKU: Nemotron 3.5 Lightning 30B / Nemotron 3.5 Bolt E4B). Config schema 3 adds them once to existing configs, after the user's own entries, without duplicating a model already there.
- **Gateway — Gonka (config schema 4):** two new built-in providers.
  - **GonkaRouter** (`api.gonkarouter.io/v1`): keys are plain `sk-…`, so it is chosen manually, not auto-detected. Output is capped at 4,096 tokens upstream (the gateway asks for no more, so the context math stays right), prompts above ~200K are declined, and a saturated model may be answered by a fallback model, which GonkaRouter reports in the `X-Gonka-Fallback` header. Free credit is a one-time sign-up grant, not a monthly one. Groups (main / backup): OPUS MiniMax M2.7 / DeepSeek V4 Flash; SONNET DeepSeek V4 Flash / MiniMax M2.7; HAIKU GLM-5.3 Flash / DeepSeek V4 Flash.
  - **Gonka Broker** (`proxy.gonkabroker.com/v1`, `gnk-prx-` keys auto-detected): the free tier is a monthly grant at 6 requests/minute (`GET /test-auth` shows `maxRpm`). Context and output limits come from its catalog (`max_output_length` is now parsed). Groups: OPUS MiniMax M2.7 / GLM-5.3 Flash; SONNET DeepSeek V4 Flash.
  - Both stream usage (`stream_options.include_usage`). All 9 group entries were verified live through `executeGroupChat` with a tool call.
- **Gateway — Ollama Cloud, Alibaba Model Studio, Vercel AI Gateway (config schema 5):** three new built-in providers, each with a main/backup pair in every group. Endpoints were checked live (401 without a key). Ollama and Vercel model IDs were checked against their live catalogs; Alibaba's come from its docs, since its catalog needs a key.
  - **Ollama Cloud** (`ollama.com/v1`, manual): OPUS GLM-5.4 / DeepSeek V4 Pro; SONNET Kimi K2.7 Code / MiniMax M3; HAIKU DeepSeek V4.1 Flash / GLM-5.3 Flash. Billed per token, with no published free allowance; plans include monthly credits.
  - **Alibaba Model Studio, Singapore** (`dashscope-intl…/compatible-mode/v1`, manual, since keys are `sk-…`): an optional **Workspace ID** switches to the recommended `{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com` host. The ID is validated, so it can't change the host to anything else. Each model has its own 1M-token free quota for 90 days, so all six models are different: OPUS Qwen4-Max / Qwen3.8-Max; SONNET Qwen3.7-Plus / Qwen3-Coder-Plus; HAIKU Qwen3.8-Flash / Qwen3-Coder-Flash.
  - **Vercel AI Gateway** (`ai-gateway.vercel.sh/v1`, `vck_` keys auto-detected): $5/month free credit on Free-Tier models. OPUS Beam Contributor ($0; prompts may be used for training) / Kimi K2.7 Code; SONNET MiniMax M3.1 Flash / MiMo V2.6 Flash; HAIKU Nemotron 3.5 Lightning ($0) / Qwen3.7 Flash.
  - `resolveProviderUrl()` (shared by the adapter, the key test and the model catalog) replaces three copies of the `{accountId}` substitution. The dashboard's account field is driven by `accountIdLabel` (Cloudflare required, Alibaba optional). The model catalog parser reads Vercel's `max_tokens` and `modalities.output`.

## 0.16.0 — tidy thinking, batch reads, no "proceed" needed, stream-error failover

- **One working-notes card per turn.** Reasoning segments of the same turn (one before each tool round) go into the same card instead of a new card each time. The card moves to the bottom while it streams and collapses when the segment ends. The "Thought for Ns" time is the total, segments are separated by a thin divider, and empty or whitespace segments are dropped. It is recorded as one history entry that grows with the card. Saved chats from older versions are merged per request when replayed.
- **Thinking indicator always below the newest message** (it could appear above the user's message when `chatStart` arrived first). **Time and copy/rewind buttons now sit under each message.**
- **Batch reads:** `read_file` accepts `files: [...]` (up to 10 items). Each item takes the usual fields (path, start_line/end_line, before/after, expand, symbol), and bare path strings and `path` arrays also work. Outputs share a 60k-character budget, and a cut file ends with the exact call that continues it. The work log shows "Reading N files".
- **Acts instead of announcing.** A reply that only announces work ("I'll dig into the webview…") with no tool call gets an automatic continue note (at most 2 per request), so Plan mode reads the code and drafts the plan without the user typing "proceed". The note is marked `[Kairo auto-continue]` and is not counted as a user request when archiving or summarising history. The prompt also says so, and Plan mode is told to investigate and draft in the same turn.
- **Upstream stream errors fail over** (for example Kilo's "all generated tool calls were hallucinated…"):
  - **Gateway:** `peekStreamStart` reads the start of each upstream stream. If the stream opens with an error event, it counts as a model failure and the backup model is tried in the same request. An error event mid-stream calls `markStreamFailure`, which marks that model as failed for the turn.
  - **Extension:** if nothing visible had streamed, it retries the round (at most twice), so the retry goes to the backup. When the error was about made-up tool calls, a one-off hint lists the real tool names.

## 0.16.1 — more room for chat, and the model learns from rejected tool calls

- **Compact header:** "KAIRO · AI CODING AGENT" sits on one line, with a **+ New session** button next to history and settings (it is still in the ⋯ menu too). The Build/Plan row and the "Plan mode · no files will be changed / model / New session" line are gone. **Build/Plan, the model picker, Attach, Context and Terminal & permissions now sit inside the input box**, and the model menu opens upward. That frees about 110px for messages.
- **Each answer names the model that wrote it** in its footer ("Kilo Code / particle-ai/particle-1:free"), next to the time and the copy button. It is saved with the chat (`route`), and the model picker's tooltip shows it while the request runs.
- **Rejected tool calls are corrected instead of ending the turn.** Some providers (Kilo) throw away the whole reply when the model calls a tool that wasn't offered, so the model never sees a normal "unknown tool" result. The gateway now retries **the same model once** with a note saying what was rejected and listing the exact tool names. Only if it fails again does the gateway move to the backup model. Such errors count as model failures, not as "invalid request", which used to stop every model.

## 0.16.38 — deliberate rewrites in chunks

- Build guidance allows full rewrites when they are more appropriate and safer than incremental fixes, after inspecting and preserving required behavior and user changes.
- `draft_file_chunk` assembles ordered pieces in memory for one chat; it can inspect or discard a draft without changing the real file. `apply_file_draft` writes only when all declared chunks have arrived and the saved file still matches the original baseline. Unsaved editor changes block full rewrites.
- Applying goes through ordinary Build-mode file approvals, editor diagnostics, verification tracking and write history. Approval cards show up to 20,000 characters of the assembled draft. Drafts are ephemeral and are lost when the chat is reset, rewound, archived or the extension restarts. Chunked rewrites are unavailable inside staged plans, whose checkpoints cannot yet track them safely.
- Ordered chunks cannot prove that the AI generated correct or complete code. Review, editor checks and project verification are still needed; external processes can race file operations, and VS Code save failures may leave changes in an unsaved buffer.
- User chose existing tests only: no new automated tests were added for this feature. Existing checks and a manual simulated-editor smoke exercise are recorded in the delivery notes; real VS Code behavior remains unverified.

## 0.16.37 — shorter, structured Build guidance

- Build mode now uses one compact workflow: understand → inspect → plan → change → verify → report, with focused recovery, editor safety, tool use, high-stakes security and truthful completion rules. Project rules, workspace context, image guidance and the project's verification command remain conditional.
- Build-mode thinking reminders no longer require a four-part template on every call; native reasoning is not duplicated and non-native reasoning is asked to be brief and evidence-focused. Other modes' reminders and model routing are unchanged.
- The base Build prompt is shorter; tools, conversation history, files and dynamic context still consume additional tokens. Prompt compliance, actual model behavior and real VS Code diagnostics are not guaranteed by these wording changes.

## 0.16.36 — guided work and honest diagnostic reporting

- Give Build-mode agents an evidence-based step-by-step workflow: track completed work and unresolved errors, inspect current files before changing them, preserve user changes, and avoid repeatedly restarting or rewriting files after failed edits.
- Instruct Build and stage executors to check editor diagnostics for every edited source file after the last edit, report unresolved or unavailable diagnostics, and distinguish proven errors from suspected pre-existing ones. Also check affected open files in normal Build mode.
- Report build, type check, lint and tests separately and never claim a UI or database operation worked without observing it. The existing final-check reminder reinforces diagnostics and truthful reporting.
- These are guidance changes, not a hard enforcement mechanism or circuit breaker. Models can still disregard instructions; editor reports can be delayed or unavailable. Real VS Code testing remains necessary.

## 0.16.35 — current editor text and safe saves

- `read_file` reads a dirty VS Code editor by default and labels it UNSAVED; `version:"saved"` explicitly reads disk, including in batched reads. With no unsaved editor text it reads disk as before.
- A whitespace-only textual difference is identified without claiming that it is semantically harmless. The two versions are not silently merged or discarded.
- Before a targeted edit, or via the Build-mode `save_editor_file` tool when a saved file is needed, Kairo saves the editor buffer only when it knows a clean baseline, the disk still matches that baseline, and the AI has read the current editor text. Full-file overwrites are blocked while the editor is dirty. It tells both the user and the AI. If the baseline is unknown, a conflict is detected, or the save fails, it stops and asks for manual resolution. Format-on-save can alter the buffer, so re-read as needed.
- Baselines are recorded for clean documents at extension activation, opening and saving. A document already dirty before Kairo starts is deliberately not auto-saved. Concurrent external changes can still race checks; VS Code's own save conflict handling remains necessary. Staged plans require the user to resolve unsaved files first.

## 0.16.34 — safer VS Code file saves

- Existing files are edited through the VS Code document instead of writing directly to disk behind an open editor.
- Before applying, Kairo checks for unsaved editor text and disk changes; new files are created exclusively, never overwritten if another process creates them first.
- A rejected or failed save is reported as a failure, not a successful edit. Edits may remain unsaved in the editor; review and resolve any conflict before retrying.
- Other programs and editor windows can still change files concurrently, and VS Code can still report conflicts. The fix does not force-overwrite them.

## 0.16.33 — "Done" means the real build passed; the automatic second opinion moves to plans

**I1: verify with the project's real check.** `npx tsc` can pass while `pnpm run build` (`tsc -b && vite build`) fails.
- `.kairo/verify.txt` holds the project's verify command(s). It is written when the workspace map is made, or at the first
  code change, from the project's files: the `build` script first, then `typecheck`/`check`, Cargo/Go, else `npx tsc -b`
  (project references) or `npx tsc --noEmit`. The user can edit it.
- The system prompt names it in bold (Build mode). Only that command passing (through any package manager: `pnpm build` =
  `npm run build`, also in a `&&` chain) counts as verified; a passing lint or bare `tsc` does not.
- Nothing to build (bots, scripts): Kairo works out a clean-pass check that exits by itself (tests, `node --check`…) and
  runs it with `"verify": true`; a passing, non-trivial one is saved to the file (an `echo` never counts).
- The final-check reminder and the `⚠ Not verified` line name the command.

**I2: second opinion.** Build mode works step by step: no automatic review and no `second_opinion` tool argument; the
"Second opinion" button stays on edit, command and Build-plan cards. In Plan mode the finalized (staged) plan is reviewed
automatically when the setting is on; draft plans have the button. "Send fixes" asks Kairo to revise the plan with the
findings. A plan review that finishes after the request ended is kept for a chat that is off screen.

## 0.16.32 — A dropped reply ("terminated") is carried on, and no answer ends looking verified when it was not
- **"terminated" is no longer a dead end:** when the provider closes the connection in the middle of a reply (Node reports "terminated"; also resets and timeouts), or the connection to the gateway drops, Kairo keeps what was already written and the next model carries on from there (up to 3 tries, with a short "Retrying" note). Before, this only happened when no answer text had appeared yet; once the model had started writing, the turn ended with the raw "terminated" error. A provider that rejected made-up tool calls is still retried with the list of real tools. Stop still stops.
- **Honest ending ("Not verified"):** in Build mode, when code was changed in the request and no check (build, type check, lint, tests) passed after the last change, the answer ends with one plain line: "⚠ Not verified: …" — no check ran, the last check (named) failed, or the check was declined. It is based only on what really ran (exit codes), never on what the model says ("verified", "ready for production"). The line stays in the chat, so the model also knows next time. No line when the checks passed or nothing in the code changed.

## 0.16.31 — Kairo decides on a second opinion, a 5-second auto-approve countdown, reviewer thinking behind a button
- **Kairo decides when a terminal command or file edit gets a second opinion:** `run_command`, `edit_file` and `write_file` have a `second_opinion` switch (plus an optional `second_opinion_focus`: what the reviewer should look at). The rule is in bold in the tool descriptions and in a short "Second opinion" section of the Build prompt, so small models notice it: use it when unsure, and always for money, payments, bank details, login/auth, permissions, deleting or overwriting data, migrations, deploy/publish, git push/reset. The card says "Kairo asked for this check: …". Supabase changes keep their automatic review of sensitive SQL. Supabase, terminal and file cards all have the **Second opinion** button again.
- **The reviewer thinks first:** it is told to think inside `<think>` before the JSON verdict (12k tokens of room; native reasoning is requested too). Its thinking sits behind **Show thinking** on the review box; it is never sent to Kairo. **Send fixes to Kairo** sends only the findings (saves tokens). If the reviewer runs out before the verdict, its thinking is turned into a verdict with one short follow-up.
- **5-second countdown before anything is auto-approved:** terminal commands (auto-approve terminal), file edits (auto-approve edits: each file's first edit in a request), undo, Supabase changes ("Always allow for this project") and auto-approved plans now show their card with "Auto-approve is on: this runs in 5s" plus **Do it now** and **Wait, I'll decide**. The timer runs in the extension host, so a chat that is not on screen still goes ahead. Checks (tests, tsc, lint), reads and "Allow this session" commands still run straight away. With a second opinion running, the countdown waits for it: "looks right" starts it, problems / no clear answer / an error stop it and the card waits for you. Pressing Second opinion yourself during a countdown also stops it.

## 0.16.30 — No more "cut off" errors, revise a plan in one go, cheaper Supabase map, model groups you can edit
- **Cut-off replies (the plan-mode error):** the gateway now refuses a model that would have less than 8,192 tokens left for its reply (`gateway_min_output_tokens`); before, a 125k chat on a ~128k model left about 1k, the model spent it thinking and was cut off. A reply cut off while still thinking is **never shown as the answer** any more (the thoughts stay in the working notes). Kairo does not ask the model to "continue"; it retries at once with more room: older steps are moved out of what is sent and the gateway skips the model that ran out of room (`gateway_retry_cut_off`). If even that fails, one short plain message, no "press Continue". A very long visible answer that is still cut after three joins is kept, with a small note.
- **Room is made earlier, also in the middle of a request:** once what is sent passes 70% of the model's window, only the 4 latest tool results stay word for word, then long results and notes of earlier requests become one-line notes (read_output brings any of them back). Between requests the archive limit is now 70% of the window (was 85%). A 413 "too big for every model" also makes room and retries instead of failing; a model refused for size is no longer blocked for the rest of the turn.
- **Tell Kairo… on plans:** the draft plan card and the stage plan screen have a **Tell Kairo…** button that opens a small box. Type what should change; Kairo revises the plan in one go and shows the complete revised plan again (no Keep discussing step first).
- **Supabase map on request:** every request now carries only the table names (one short line). The full map comes from the new `supabase_map` tool (always offered in Kairo; `supabase_read {"tool":"supabase_map"}` in Claude Desktop) when the AI is about to write SQL or database code. The "real columns / closest names" help on failed SQL stays. Saves about 2–3k tokens per step.
- **Checks are not repeated for nothing:** the same check command (tsc, lint, tests…) is not run again in a request when it already passed and no file has changed since (edits, undo or any other command count as changes).
- **Model groups (dashboard):** each model has **Move to…** (another plan; it keeps its settings, goes before the Groq workers, never duplicated) and **Remove** (asks first).
- **Second opinion is for Supabase changes only:** terminal commands and file edits no longer get one (no button, no automatic review). The reviewer is told not to write out its notes; if it still does, one short follow-up turns its notes into a clear verdict, and its raw notes are never shown as the result (before, a 20,000-character "unsure" could appear). Each review box says in one line what it is. **Send fixes to Kairo** appears when problems were found; with no clear answer there is **Ask again** instead.
- **OPUS ("Optus") lost the weak free models:** OpenRouter Nemotron 3 Ultra (free), Kilo Nemotron 3 Ultra (free) and Kilo Particle-1 (free). Existing configs lose exactly these three entries once (config schema 7); they can be added back by hand.

## 0.16.29 — Chats like ChatGPT, Supabase errors that help, pnpm in Kairo's terminal
- **Chats (the old "Task history"):** every chat in this workspace, newest first, grouped Today / Yesterday / Previous 7 days / Older. A chat that is working shows **Working** with a spinner, one waiting for your answer or approval shows **Needs you**, and queued messages are counted. Opening the list, reading any chat and starting a new chat are never blocked. A chat that is still working cannot be deleted.
- **Several chats at once:** a chat keeps working when you open another one. When you come back, everything it did while you were away is drawn exactly as if you had watched (cards, answers you gave, notes), then saved. A small line above the message box shows when another chat is working or needs you, with **Open**. A chat that finishes in the background shows a short "Finished in the background" message.
- **Only one chat changes files at a time** (a Build request or a plan being carried out), so one chat can't overwrite what another is fixing. Teach chats and plan drafting only read: any number run side by side. Chats running next to the one that changes files are told which files it is changing (Plan mode avoids planning edits to them), and a chat that continues later is told which files other chats changed in between (it must read them again and keep those changes).
- **Queue:** sending while Kairo is busy asks where the message goes: **this chat** (it waits for the current request) or **a new chat** (Teach/Plan start right away; Build waits until the chat that changes files is done). Waiting messages show above the message box with **Edit** (back into the message box) and **Remove**, and start by themselves. Cancelling the question puts your text back.
- **Plans:** **Approve Plan** respects the one-chat-changes-files rule (it queues if needed). Before a plan runs, Kairo checks whether any file it relies on was changed since the plan was worked out (by another chat, by you, or by another tool) and offers **Rethink** (Kairo reads them again and updates the plan in Plan mode) or **Run anyway**.
- **Per-chat file tracking:** each chat remembers which version of a file it read, so a chat can never overwrite a file that only another chat read, or one another chat changed after it read it. Each request tells the gateway its own mode (`gateway_mode`), so a Teach chat and a Build chat running together are handled correctly.
- **Supabase map:** Kairo (all modes, Teach included) and Claude Desktop now get the real database map automatically (every table with its columns, types, keys and relations, plus functions, enums and buckets), so the AI uses real names instead of guessing (it guessed `sellers.logo_url` twice). Before, the map was only available as tools the AI had to remember to call.
- **Supabase errors that help:** when SQL fails with "column … does not exist", the error goes back to the AI with the table's real columns and the closest names (e.g. `store_logo`), and an instruction to ask you before adding a column. Missing tables list the closest tables; wrong function calls list the real signatures.
- **pnpm in Kairo's terminal:** `pnpm run build` failed in Kairo's Git Bash with "Cannot find module 'c:\c\Program Files\nodejs\…pnpm.js'". Kairo had switched off Git Bash's path conversion for every command; it is now only switched off for commands that use Windows-style switches (like `taskkill /F`), so pnpm, npm, npx and node work normally. Same fix for Claude Desktop's terminal tool.

## 0.16.28 — Kairo sees the editor's errors (like Antigravity) and stops guessing names
- **Errors after every edit:** after each file edit Kairo waits for VS Code's language servers (TypeScript, ESLint, Python…) and adds the file's errors to the edit's result, the same red squiggles you see. New errors are marked **[new]** with the code line, e.g. "2 errors, 1 NEW: line 2564 Cannot find name 'selectedBank'". If the edit broke another file (e.g. a removed export still imported elsewhere), that is listed too. A file nothing checks gets no claim either way. Plan and Teach mode are unchanged.
- **New tools (reads, no approval with "auto reads" on):**
  - `get_problems`: the Problems panel for a file or folder (up to 40 files), errors first, with the code line. Without a path: what the editor knows right now.
  - `find_references`: every place a variable, state setter, prop, function or type is used (VS Code's "Find All References"). Kairo must use it before deleting or renaming anything (it removed `selectedBank` while `setSelectedBank` was still used).
  - `symbol_info`: a symbol's real type (the hover text) and its definition with code, also inside node_modules type files: real field names, props and function signatures instead of guesses.
  - `package_exports`: the exact names a library exports, read from its type definitions; `filter` finds names containing a word (e.g. `@phosphor-icons/react` + "spin circle" → CircleNotch, SpinnerGap…). Kairo was guessing Loader/Spinner/Refresh one by one.
- **node_modules when needed:** still skipped in normal searches and listings, but `search_files` and `list_files` with a folder inside node_modules now search and list it fully, including a library's `dist/` and `build/` (they were skipped before). pnpm's linked packages show as `name/ (link)`. A blocked `grep`/`ls` in node_modules now also suggests `package_exports`.
- **Error-fixing rules in Build mode:** read the errors after each edit and fix new ones at once; collect all errors and group them by cause; never delete, rename or change anything before `find_references`; don't rename things to silence "unused" warnings (no `_secretKey`); never guess names; if an edit raised the error count, undo it instead of stacking fixes; done means no new errors and the checks pass. Stage executors also get the four new tools.

## 0.16.27 — Second opinion on important changes, clearer cards and notes
- **Second opinion (like Claude's checker):** file-edit, terminal-command and Supabase cards have a **Second opinion** button. Another model reviews the change against what you asked, Kairo's notes and a checklist (correctness, edge cases, security). The reviewer is Optus, or Sonnet when Optus is doing the work. Its verdict appears on the card before you decide: "looks right", or a list of problems marked Serious, Should fix or Minor, each with a fix. **Send fixes to Kairo** declines that version and gives Kairo the findings; Kairo proposes a fixed version, which asks again.
- **Automatic for sensitive changes** (new switch **Settings → Second opinion on important changes**, on by default): SQL touching security, functions, policies, grants, money or private data, or deleting data; risky commands (deploy, db push, rm -r, force push); edits to auth, payment, migration and .env files.
- **Failed changes are now visible:** an approved card that failed says so in the card ("It failed, so nothing from it was saved: <error>"), and the failed step in the work log shows the error. The next card is marked **"Try 2: the first try failed with … Nothing from it was saved."**, with a "What changed since the failed try" line diff.
- **Kairo checks security and edge cases before proposing high-stakes SQL or code** (bank details, payments, auth, personal data): it checks who can call it, fields only trusted code may set, NULLs in unique keys, SECURITY DEFINER and search_path, default PUBLIC execute rights, RLS per operation, invariants like "one primary account", and transactions. When it proposes such a change, it says in one line what it checked.
- **Copy buttons** on approval previews (SQL, file edits), terminal commands and terminal output. File-edit cards now show the edit itself (replace / with, or the new file's content), not just the path.
- **Per-step notes:** a small, faint 💭 button on each work-log step, approval card, terminal card and question opens only the notes Kairo wrote just before that step. The big notes card stays.
- **Formatting:** working notes show bold text, `code` and headings instead of raw `**`, backticks and `##`, and a line repeated word for word is shown once. Questions render markdown (headings, lists, code boxes with Copy). Long context sits in a short scrollable box with "Show all", and the question itself is highlighted at the bottom.
- **Thinking animation:** dots in the notes header while notes stream, and the "Working" indicator comes back after each notes segment, so there is always a sign that Kairo is still working.

## 0.16.26 — Supabase (part 3 of 3): Claude Desktop can use Supabase too
- **Gateway dashboard → Connect Clients → "Supabase for Claude Desktop":** sign in with the browser (or paste an access token), pick **the project Claude Desktop works on**, and optionally its **project folder** (needed for storage uploads from files, Edge Function deploys and migration files). **Test connection** shows the Postgres version and table count. The sign-ins are shared with Kairo; each Kairo workspace still picks its own project. The project is saved in `gateway\data\supabase.json` (git-ignored).
- **Five tools in Claude Desktop** (after restarting it): `supabase_tools` lists the 6 groups (database, schema, storage, edge_functions, settings, debugging) and loads one group's tools only when needed, so they cost almost no tokens until used; `supabase_read` runs anything that only reads; `supabase_change` runs changes; `supabase_changes` lists what changed; `supabase_undo` undoes one change. Everything Kairo can do with Supabase (RLS, logs, functions, advisors, locks, storage, settings…), Claude Desktop can do too.
- **Every change asks first:** Claude Desktop shows a box with what will change (the SQL or settings, risks, and whether it can be undone): tick and Submit to allow, Decline to stop (nothing runs). If Claude Desktop can't show that box (older app, or the box gets no answer), nothing runs, and from then on Claude Desktop's own Allow/Deny card for the tool is the confirmation: choose "Allow once", not "Always allow". The dashboard switch **"Allow changes without asking"** skips the box for normal changes; risky ones (deleting data, drops, settings) still ask.
- **Only Build mode changes anything** (type `/build` in Claude Desktop, or the Mode button on the dashboard). In Plan and Teach mode Claude Desktop only sees the reading tools, and the gateway refuses changes too.
- **Backups and undo, like Kairo:** rows are backed up before deletes/updates, dropped tables go to the `kairo_trash` schema, old definitions are kept. Backups are in `gateway\data\supabase-backups\` (git-ignored, signed by your gateway). Schema changes are also written to `supabase/migrations/` in the project folder. The dashboard's **"Recent changes made by Claude Desktop"** lists them with an **Undo** button that first shows the steps and warns if things changed since.
- Files for uploads and deploys can only come from inside the chosen project folder (35 MB per upload, 2 MB per function file).

## 0.16.25 — smarter in Claude Desktop: asks first, searches smart, checks its work; Auto mode no longer blocked by the gateway
- **Why Claude Desktop (Cowork / Code) seemed dumb:** from the 3rd step of a task the gateway cut Claude's own instructions to their first 1,800 characters and every tool description to 160, which threw away how to search, when to ask and how to check the work. It also added "Execute the approved plan step-by-step" in Build mode even when there was no plan, so the AI never asked. **Now Claude's instructions and tool descriptions reach the model whole** (more input tokens per request; a model whose window is too small for them is skipped automatically).
- **New Build note for Claude Desktop:** ask a short question when something important is missing (which project or folder, what exactly) instead of scanning the disk or guessing; keep node_modules, .git, dist, build out of searches unless the task needs them; if something is blocked, say so and ask instead of quietly delivering something else; **final check**: after code changes run the project's existing checks (build, type check, lint, tests) without asking, fix and re-run until they pass, ask before writing new tests. Plan mode gets the asking and searching rules too.
- **Auto mode "no usable answer" / blocked commands fixed:** Claude's Auto mode asks a second AI to approve each command, and it has to answer in an exact form (e.g. one word). The gateway put the `*[BUILD | OPUS -> …]*` label in front of that answer and added its notes to that request, so Claude couldn't read the answer and blocked the command; slow free models made it wait for minutes. Now these background requests pass through untouched and unlabelled, and the safety check goes to the fast **HAIKU** group (change with `GATEWAY_SIDE_CALL_GROUP=SONNET` or `OPUS`) with enough output room for models that think first. The console shows `[ANTHROPIC side call]` when it recognises one. Chat titles are no longer labelled either.
- **Kairo:** asks when something important is missing (ask_question with options) instead of only when a wrong guess is costly; skips node_modules unless needed; **checks run without asking** in Build mode (new switch Settings → Terminal access → "Run checks without asking", on by default: `npm run build`, `npm test`, `npx tsc`, lint, pytest, cargo check… alone, not chained with other commands); if a Build reply ends after code changes without a check, or right after a failed check, Kairo reminds it (at most twice): run the checks, fix, run again. Edits to docs only need no check. A check you reject is not asked for again.
- Note: Claude's Auto mode only trusts the folder the session was started in. Start the session in the project's folder (not `C:\Users`), or switch Auto to the ask-me mode.

## 0.16.24 — Supabase (part 2 of 3): every change can be undone, with backups
- **Before each change, Kairo saves what it is about to change, in the same database request as the change** (all or nothing): the rows it will update or delete (inserted rows are tracked too), the values of columns that get dropped or retyped, and the old definitions of tables, functions, triggers, views, indexes, policies, constraints and grants. **DROP TABLE moves the table into a trash schema** (`kairo_trash`, with a timestamped name) instead of deleting it. TRUNCATE keeps a copy too. Settings changes keep the old values (never secrets such as passwords or keys).
- **Settings → Supabase → Changes:** every change Kairo made to this project, newest first, with a short summary ("public.orders: 2 updated, 1 deleted (3 rows backed up)", "added column status", "Recorded as migration …"). **Undo** first shows exactly what it will do. If someone changed the same things afterwards, it says so and nothing runs unless you choose **Undo anyway**. An undo is itself a change in the list, so it can be undone too. Things that cannot be undone are labelled (e.g. VACUUM, or enum values that were added).
- **Approval cards say whether the change can be undone.**
- **Backups live in the workspace** at `.kairo/db-backups/` (one file per change, with its own `.gitignore` so real rows are never committed; "Show backups folder" opens it). They are signed by your gateway: an edited backup file is refused.
- **Schema changes are written to `supabase/migrations/<version>_<name>.sql`** (the same name the project's migration history uses, like the Supabase CLI), and so are their undos.
- Rows are put back in the right order for foreign keys, with the table's triggers paused, and ID counters are moved past restored rows. Tables without a primary key work too. A change can back up at most 20000 rows / 25 MB, a larger change is stopped and rolled back, so nothing changes.
- **Check after updating:** this was tested against a real Postgres (PGlite) and the Management API's documented behaviour, not yet against a live Supabase project. One thing to confirm on a live project: that a request with several statements runs as one transaction (it is designed for that). If a change fails, the error says so and nothing should be half-done.

## 0.16.23 — Supabase (part 1 of 3): connect, pick a project, Kairo reads and changes it
- **Settings → Supabase:** "Sign in with Supabase" opens the browser (Supabase's own sign-in and Authorize page). Or paste an access token (`sbp_…`, Account → Access Tokens). The gateway keeps the sign-in in `gateway\data\supabase.json` (git-ignored, private file) and refreshes it by itself. Each workspace picks **its own project** from a dropdown; **Test connection** asks the database a tiny question and shows the Postgres version and table count.
- **What Kairo can do** (tools in 6 groups, loaded only when needed, so they cost no tokens until then): map the database; describe any table, view or function (columns, relations, indexes, triggers, policies, grants, full function source); read data (runs as Supabase's read-only user, so it can't change anything); insert/update/delete and dummy data; tracked migrations for tables, columns, functions/RPCs, triggers, views, enums; row level security (create/update/delete policies, enable/disable/force RLS); extensions; TypeScript types; storage (buckets, list, **upload from a workspace file**, download, move, copy, delete, signed/public URLs); Edge Functions (list, read, deploy from workspace files, delete) and their secrets; project settings (auth, API, database, pooler, storage, realtime, network, SSL) and any other Management API call for the project; logs (API, Postgres, auth, storage, realtime, functions); security/performance advisors; running queries and **Postgres locks**, cancel/terminate.
- **Every change asks first:** a card shows what it does (the SQL, or the settings/files) and warns about risky changes (DELETE/UPDATE without WHERE, drops, turning off RLS). **Allow / Deny / Always allow for this project.** The per-project switch "Run changes without asking" is in Settings → Supabase; risky changes still ask while "Always confirm destructive actions" is on. **Only Build mode changes anything**: Plan and Teach can read the database only. Plan stages don't use Supabase yet.
- The gateway's Supabase routes answer **localhost programs only** (a website open in your browser cannot use them).
- **Next:** part 2 adds undo and backups (rows saved before deletes/updates, dropped tables to a trash schema, old function/policy definitions kept, migrations written to `supabase/migrations/`, a changes list with Undo). Part 3 lets Claude Desktop use the same connection.

## 0.16.22 — "100-request safety limit" no longer cuts big jobs short
- **What it was:** the gateway allows a fixed number of AI calls per request (every file read, edit or command is one), so a stuck loop can't use up your quotas. It was 100, too low for jobs like fixing warnings across 14 files, and a staged plan shared those 100 across all its stages.
- **Now 250 per request, and per stage** for staged plans. Change it with `GATEWAY_MAX_TURN_REQUESTS` in the gateway's environment (minimum 10).
- **Plain message instead of "Gateway error 503":** "Kairo paused: this request reached the gateway's limit of 250 AI calls… Nothing is lost. Press Continue to keep going." Continue (and a stage retry) starts a fresh count.

## 0.16.21 — Build mode edits straight away; plans are a setting
- **New setting "Plan first in Build mode"** (Settings → Workspace access, `kairo.build.planFirst`), **off by default**. Off: Build researches and edits straight away, with no plan card. On: the old flow (research → plan → approve → edit). Plan mode is unchanged for plans you discuss and finalize.
- **File approvals without a plan:** with "Auto-approve file edits" off, Kairo asks once per file per request ("File edit", Allow / Deny); more edits to an allowed file don't ask again. Denied: it continues without that file. With auto-approve on it just edits. (Before, edits were only ever approved through a plan.)
- **No more re-planning for one extra file:** with Plan first on, a file that is not in the approved plan gets a small "Also edit this file?" card (Allow / Deny) instead of a whole new plan. Plans are also told to list every file (no "various pages").
- Files allowed with a card are remembered when a failed or stopped request is continued.

## 0.16.20 — "Gateway stream ended without a completion reason" fixed
- **Why it repeated 3 times in a row:** when a provider's reply stream stopped half-way (no "finished" signal), the gateway didn't notice, so Kairo's "retry with the backup model" went back to the **same** model and failed the same way. Now the gateway marks that model as failed for the rest of the request (the retry really goes to the next model) and writes it to the error log as `stream_error` with the model name (`node scripts/show-errors.mjs`).
- **The reply is carried on, not thrown away:** if part of the reply had arrived, Kairo keeps it and asks the next model to continue exactly where it stopped; the parts become one reply (the "carry on" note is not kept in history). If nothing had arrived it simply asks again. Up to 3 times per request; only then does a plain error with Continue show.
- **Gemini (AQ. keys) converter fixes:** the last event of a reply was dropped when it had no trailing newline (it usually carries the "finished" signal); a reply that stops without finishing no longer ends with a fake `[DONE]`; a blocked prompt becomes an error that fails over instead of an empty reply.
- **`[DONE]` counts as finished** in the gateway and in Kairo, so providers that never send a finish reason are not mistaken for broken ones.

## 0.16.19 — fewer tokens per request: 3/4/older history, shortened output, tools on demand
- **History in three tiers.** The model gets the **last 3 requests word for word** (plus the one in progress). The **next 4** appear in its instructions as **detailed summaries** (Asked / Decisions / Done / Findings / Open), **older ones as one-line summaries**. Any of them can be read **word for word** with `recall_history` and its id (long ones in parts) or found with a query. A "request" is your message plus everything up to your next message: replies, notes, commands, questions, and Kairo's own notes (auto-continue, Continue/handover, self-check), which no longer count as separate requests. Each request is now archived on its own (it used to be several lumped together). Setting: `kairo.archive.keepRequests` (default now 3, was 7).
- **Groq writes the summaries.** When a request finishes, the gateway's Groq models (gpt-oss-20b, then gpt-oss-120b, then the other Groq workers) summarize the request that the next message will move out of the word-for-word window, so the summary is ready when it's needed. One call at a time, small inputs (Groq's per-minute limits); new gateway route `POST /api/summarize`. If no Groq model answers, the old copied-snippet summary is used and the real one is added when it arrives.
- **Long command output: only the end is sent**, with a header: how long it was, which earlier lines mention errors or failures, and the id of the saved full output. `read_output` shows any part by line range ("120-160", "-50"), by word or phrase (with lines around each match), or the block around a line. Full outputs are kept for 7 days in the extension's storage.
- **Older results inside a long request become one-line notes.** Only the latest 10 tool results of the request in progress are sent word for word; each older one (if longer than 800 characters) is replaced by a note with its id ("an earlier read_file result (src/x.ts), 6,100 characters — read_output with id … shows it again"). Long working notes from those older steps keep their first 600 characters. Answers to questions and plan decisions are never hidden, earlier requests are not touched, and nothing is deleted: only what is sent changes. Example: a 40-step request with ~6,000-character results drops from about 1.2M to about 0.5M tokens in total.
- **Rarely used tools are loaded on demand.** git_info, get_diff, list_changes, undo_changes, recall_history, workspace_map, fetch_url, web_search and ask_haiku/sonnet/opus are listed with one line each in `load_tools`; the model loads the ones it needs (several in one call) and they stay loaded for the rest of the request. Core tools (reading, searching, editing, commands, questions) are always sent in full; get_diff stays in full in Build mode (the self-review uses it) and recall_history whenever there are archived requests. A rare tool called directly with correct arguments still runs. Saves about 1,100–1,300 tokens per model call.

## 0.16.18 — long replies no longer fail, Plan→Build switch is clear to the model
- **Why "Model response was truncated" kept coming back:** when a client didn't ask for a reply length, the gateway capped every reply at 4,096 tokens (thinking included). A finalized plan with real code for each stage is often longer, so every Try again hit the same wall. Now Kairo asks for room for long replies (`gateway_output_tokens`, 16,000) and the gateway raises the limit per model as far as that model allows: its own output cap and what is left of its context window after the input. No model is skipped for it; Groq and GonkaRouter keep their limits; Claude Desktop and other clients are unchanged.
- **A reply that is still cut off is continued, not failed:** Kairo asks the model to carry on exactly where it stopped and joins the parts (up to 3 times), for answers and for finalized plans. A cut-off tool call (e.g. writing a huge file) is not run; the model is asked once to use smaller steps. Only if that also fails does an error show, and it now says what happened ("the plan was longer than the model's output limit… Try again or ask for fewer/smaller stages") instead of "stage paused".
- **"Finalization unexpectedly requested a tool":** finalizing offers no tools, but some models call one anyway. Kairo now asks again for the plan as text (twice) instead of failing straight away.
- **Mode switches are told to the model.** After the user switches mode (e.g. Plan → Build), the next message carries "the user switched from PLAN mode to BUILD mode… earlier tool results about plan mode no longer apply", so old "Plan mode is read-only" results in the chat don't make the model think it is still blocked. Continue says which mode is current. Switching while Kairo is working shows that the new mode applies from the next message (a running request keeps its mode).
- **Gateway no longer interferes with Kairo's mode or history:** a "/plan" in a Kairo message no longer switches the shared gateway mode, and a short "continue"/"ok" no longer archives Kairo's earlier conversation (that "approved plan handoff" is for other clients only).
- The 12,000-character check on the Build prompt is now only a 20,000-character guard against accidental bloat; prompts are written for accuracy first.

## 0.16.17 — code in working notes, handover after a failure, text size sliders
- **Code in Kairo's working notes stays together.** The notes used to turn every line into its own bullet, so a ```ts block became ten bullets ("```ts", "useEffect(() => {", …). Now each fenced block is one code box: monospace, indentation and blank lines kept, scrolls sideways, with Copy. Blocks longer than 6 lines are folded with a fade and **Show all N lines** / **Show less**. A block that is still streaming already shows as a box.
- **Handover after a failure.** When you press **Continue** (after an error, Stop, or a VS Code reload), the next model also gets a handover built from that request's saved notes: the most recent working notes (about 4,000 characters), what was actually done (files read/edited, commands with exit codes, commands you rejected or redirected) and the error that stopped it. Retrying a **paused plan stage** does the same for the stage, and says its file changes were rolled back. The model is told the notes are unverified scratch notes: check claims against the real files, say in one line if something looks wrong, learn from the error, and don't redo finished work. Nothing is added when there is nothing to hand over; the handover belongs to that one request.
- **Text size sliders** in Settings (gear icon) → Text size: **Text size** (the whole Kairo panel) and **Working notes text** (the notes only, on top of that), 80–200% in 5% steps, live while you drag, with a preview line for the notes and **Reset to default**. Saved in your VS Code user settings (`kairo.appearance.textSize`, `kairo.appearance.notesTextSize`), so they apply in every window from the first paint. The default is unchanged (100%).

## 0.16.16 — Teach mode
- **A third mode next to Build and Plan: Teach** (book icon in the input box). Use it when you want to *understand* — your code, code Kairo wrote, a concept such as `<Outlet />`, an error, or how a change would work. Nothing is changed: edits, plans and commands that change things are refused (with a pointer back to Build); reading, searching, web lookups and inspection commands (`git log`, `npm ls`, a test run) are allowed.
- **How it teaches** (based on ChatGPT Study mode, Claude Code's Explanatory/Learning styles and Google's LearnLM principles): it reads your code first, then gives the big idea in plain words; defines every new term the first time it appears (no more unexplained "Outlet" or "mount"); uses an analogy and says where it breaks; points at your real code (path:line); always explains **both sides** of a before/after ("today… → with the change…"); traces what happens step by step; answers the obvious next question before you ask it; flags common mistakes; says what it checked in your code versus general knowledge.
- **"How do we implement it?" is a walkthrough, not an edit:** what your app does today (quoted), the idea, each change file by file with old → new code and *why*, a trace of the scenario after the change, how to test it, then "switch to Build and say 'apply it'".
- **Checks understanding:** each lesson ends with one short "Quick check" question; answers get specific feedback; if you're stuck it explains from a new angle; "quiz me" asks one question at a time and gives you two tries before revealing.
- No "Was this task successful?" prompt after Teach answers. Replies are tagged TEACH. On very narrow panels the mode buttons drop their icons so all three fit.
- **Gateway:** `teach` is a valid mode everywhere (`/api/mode`, `data/mode.json`, the dashboard Mode button now cycles PLAN → BUILD → TEACH, and the MCP `set_mode` tool). Other clients (e.g. Claude Desktop) in Teach mode get the read-only tool filter, a short teaching instruction, and typing `/teach` in a message switches the gateway to Teach, like `/plan` and `/build`.

## 0.16.15 — voice works before Parakeet is installed, page screenshots in the chat
- **Windows speech fallback.** Until the Parakeet model (and its engine from `npm install`) is installed, the gateway transcribes with the speech recogniser built into Windows (System.Speech through Windows PowerShell): offline, nothing to download, but less accurate and without punctuation (each phrase becomes a sentence). The mic button and the dashboard's Record button therefore work straight away; Parakeet takes over automatically once it is downloaded. Kairo says once per session that the basic recogniser was used; the dashboard shows "Ready (Windows speech)". If Windows has no English recogniser, the message says where to add it (Settings → Time & language → Language & region → English → Language options → Speech).
- **fetch_url screenshots are shown in the chat.** When Kairo reads a page with screenshots, the sections (up to 4) appear as thumbnails below the work log, labelled with their page position; click one to open it full size (Esc closes). Saved chats keep only the image IDs and load the pictures from the gateway when reopened ("No longer stored" if they were deleted).

## 0.16.14 — offline voice input (speech to text)
- **Microphone button next to Send.** Tap it and speak; a "Listening… 0:12" bar shows above the input. Tap ■ to finish (Esc cancels). The text goes into the box at the cursor so you can check it before sending; nothing is sent automatically. English only, with punctuation and capitals.
- **Runs fully offline in the gateway.** VS Code does not let webviews use the microphone, so the gateway records it (Windows: built-in winmm through PowerShell, nothing to install; Linux: arecord; macOS: sox) and transcribes with **NVIDIA Parakeet TDT 0.6B v2** (int8, via sherpa-onnx, CC BY 4.0). The model is downloaded once (480 MB, SHA-256 checked) from the dashboard or with `npm run stt:setup`. It loads on first use (2–3 s), needs about 1 GB of memory while loaded and unloads after 10 idle minutes. Measured on 2 CPU cores: 11 s of speech in about 1 s, word-perfect on the test clips. Recordings stop at 5 minutes.
- **Claude Desktop:** the gateway dashboard (Connect Clients → Voice input) has the same Record button plus Copy text, so you can dictate and paste into Claude Desktop or any other app.
- If the model isn't downloaded, Kairo offers to open the dashboard. If nothing is heard, the message points to the microphone privacy setting.

## Gateway update after 0.16.13: more detailed image descriptions, checked by a second model
- **More detailed prompt.** Image type and shape first; positions as a region plus approximate % from the left and top; then TEXT (exact, confusable characters called out), LAYOUT (exact counts), a numbered **ELEMENT INVENTORY** (E1, E2… with type, position, size, label, state, colours, parent), COLOURS (per element, marked approx.), STYLE, **TYPE-SPECIFIC DETAILS** (checklists for code/terminal, error dialogs, app screens, mockups, diagrams, charts with values, tables as Markdown, documents, photos, handwriting) and PROBLEMS AND UNCERTAINTY.
- **Every new image is checked by a second model.** After the first description, the next working image model (a different one if possible; otherwise the same model checks itself) gets the image plus the description, rechecks text character by character, recounts items, verifies each numbered element, fixes colours and removes anything invented. It returns the complete corrected description with "8. CHECK NOTES" listing the corrections. A check that comes back with less than half of the description is not trusted and the next model checks instead (up to 4 tries). If no check works, the first description is kept and says "Not double-checked". Descriptions show "described by X, checked by Y". Costs one extra image call per new image (cached afterwards). inspect_image answers are not double-checked. No extension update needed.

## 0.16.13 — image model chain, full-page website reading, Claude Desktop images as text
- **Image backup chain.** Every image (Kairo uploads, images sent from Claude Desktop, website screenshots and inspect_image) is turned into text by the first working model in a list on the gateway dashboard (Intelligence Groups → IMAGE MODELS; ↑/↓, On/Off, Key Ready, Reset Default Order). Each model is tried with each of its keys; a model that fails, times out or returns nothing passes the image to the next one. Defaults: Gemini 3 Flash → Groq Qwen 3.8 27B → NVIDIA Nemotron 3.5 Super VL → OpenRouter and Kilo Nemotron (free) → OpenRouter Gemma 4 31B (free) → Mistral Small → Cohere Command A Vision → Cloudflare Llama 3.2 11B Vision → Gemini 3.5 Flash-Lite. The `kairo.visionProvider` setting is gone.
- **More accurate descriptions.** One structured prompt for all models: the kind of image first, then TEXT (exact, code in fences, `[unreadable]` instead of guessing), LAYOUT with exact counts, ELEMENTS, COLOURS (estimates labelled), STYLE, and PROBLEMS AND UNCERTAINTY (errors, warnings, anything cut off). Longer answers are allowed (up to 8,192 tokens), and the description records which model wrote it.
- **Claude Desktop (and any client of the gateway) sends images as text.** The Anthropic and OpenAI endpoints replace each image, including screenshots returned inside tool results, with its description, imageId and a hint to use inspect_image, before the request reaches a chat model. Descriptions are cached by image hash, so an image re-sent every turn is described once. If no image model works, the chat model is told it could not see that image instead of the request failing.
- **fetch_url reads the whole page.** Headless Edge is driven over its DevTools pipe (no new dependencies). It returns the page structure top to bottom with pixel positions (landmarks, headings, buttons, link-buttons, nav links, form fields, images), the real computed CSS (colours, fonts, sizes, radius, borders and shadows of the page, header, headings, links, primary button, inputs, cards and footer; the most used colours and fonts; `:root` CSS variables) and the visible text. With `screenshot` the full page is captured as up to 4 sections of 1100 px, each described by the image chain (two at a time). `include_html: true` adds cleaned HTML (no scripts, SVG contents emptied). If the capture fails, the old text reader is used. Kairo still asks before sending screenshots.

## 0.16.12 — "Tell Kairo instead" on terminal cards
- A terminal card waiting for approval now has a fourth button, **Tell Kairo instead**, next to Run once / Allow this session / Reject. It opens a box ("e.g. use npm, not pnpm") with Send and Back (Enter sends, Esc goes back).
- The command is not run. The card shows "NOT RUN · YOUR INSTRUCTION" and "You told Kairo: …", also in saved history. The model receives the instruction ("Follow that instruction… do not run the original command again") and carries on in the same turn. It is not counted as a failure, so it never ends the turn or pauses a plan stage, unlike Reject.

## 0.16.11 — Windows commands run in Git Bash
- On Windows, run_command uses Git Bash (bash.exe from Git for Windows), like Claude Code's Bash tool, instead of cmd.exe. Linux-style commands the models write (grep, head, ls, cat, rm, mv, `2>&1 | head -30`) now work the first time. npm, npx, node and git work as before.
- Found like Claude Code: C:\Program Files\Git, C:\Program Files (x86)\Git, %LOCALAPPDATA%\Programs\Git, then the git on PATH (its bin\bash.exe). Never WSL's System32 bash, never a git inside the workspace or node_modules. No setting; if Git Bash isn't installed, cmd.exe is used as before.
- The prompt names the shell: "bash (Git Bash on Windows): Linux commands (rm, mv, head, pipes) work…", or for the cmd.exe fallback, that head/grep/rm don't exist.
- Fixed: `npm run build 2>&1 | findstr /V "supabase is possibly"` failed with "FINDSTR: Cannot open is / possibly"". Node wrapped the cmd.exe command in \" escapes that cmd.exe doesn't understand, so the quoted text was split into file names. The cmd.exe fallback now gets the command line verbatim. In Git Bash, MSYS_NO_PATHCONV=1 keeps Windows switches like `/V`, `/F` and `/s` from being turned into paths.
- Gateway MCP (used by Claude Desktop): run_command now uses Git Bash too (same lookup; PowerShell when Git Bash isn't installed). The tool description names the real shell. The extension still runs commands itself, not through the MCP.
- Searching, listing and reading files always go through Kairo's tools. A run_command whose program is grep, egrep, fgrep, rg, ag, ack, findstr, ls, dir, tree, find, cat, head or tail is not run and gets no approval card. The model is told the exact call to use instead, e.g. `grep -rn "handleLogin" src/` → `search_files {"query":"handleLogin","dir":"src"}`, `cd src && ls` → `list_files {"dir":"src"}`, `head -n 40 a.ts` → `read_file {"path":"a.ts","start_line":1,"end_line":40}`. It never ends the turn or pauses a stage.
- Only the first program of each pipeline counts: `npx tsc --noEmit 2>&1 | head -30`, `npm test | grep fail`, `git grep`, `git ls-files`, `find … -delete`, `cat > file <<EOF` and output written to a file still run. The system prompt, the run_command description, the plan-mode note, the finalize RUN rule and the stage executor all say so.

- Plan stages go to the Groq "stage workers" first: the stage group's workers in order, then the other groups' workers (each model once, on every Groq key). Only if every worker fails do the stage group's main models take over; then the stage pauses as before (Try again / Keep discussing).
- Each stage starts from its own group's first worker (Kairo sends `gateway_stage_number`); tool rounds within a stage stay on the worker that answered.
- Gateway dashboard: each group lists "Plan stage workers (Groq)" separately from its chat models, with ↑/↓ and On/Off. Defaults: Optus GPT-OSS 120B → Qwen 3.8 27B → GPT-OSS 20B; Sonnet Qwen 3.8 27B → GPT-OSS 120B → GPT-OSS 20B; Haiku GPT-OSS 20B → Qwen 3.8 27B → GPT-OSS 120B (config schema v6 adds them). `GET /api/stage-workers` returns the order.
- Finalize picks each stage's group by how demanding the stage is (Haiku small and simple, Sonnet medium, Optus large, wide or delicate) and breaks the work into stages where it divides naturally.
- Approval screen: under each stage, the Groq worker order and how many main models take over; it updates when you change the group. Workers without a key are hidden; if none has a key it says so. The execution view shows which model did each stage.

- Finalize writes each stage as exact operations that say where and what: UPDATE path / FIND (verbatim current code) / REPLACE WITH, INSERT path / AFTER or BEFORE / ADD, DELETE path / FIND, CREATE path / CONTENT, DELETE FILE, RENAME old TO new, RUN command (expected result). Real code in every step, no invented FIND text; operations ordered so later FINDs still match.
- Plan mode reads the exact code it will change, so the plan can quote it.
- Stage executor: short dedicated system prompt (about 1.7K characters instead of the 12K agent prompt), toolset limited to edit_file, write_file, find_edit_match, run_command, read_file (stage files only, fallback when a FIND no longer matches), recall_memory, save_image. Reminder: no long reasoning, apply the next operation.
- If an operation can't be applied as written, the executor ends with "BLOCKED: reason"; the stage pauses with that reason (Keep discussing to revise, or Resume).
- While a plan waits for a choice the text box is locked with "Pick an option on the plan" + "Go to plan"; if no plan buttons remain, that button unlocks it (never stuck).

## 0.16.8 — one approval card, plans never leak as JSON, discuss keeps the plan, task check in composer
- `run_command` shows only the terminal card (Run once / Allow this session / Reject); the duplicate generic approval card is gone.
- Plan JSON anywhere in a Plan-mode reply (whole reply, fenced block, or bare object among prose) becomes the stage card; prose is kept. Only text that passes `parsePlan` matches, so teaching JSON (API responses etc.) is untouched.
- History never stores plan JSON: finalize and recovered replies keep a compact plan summary, so later replies don't imitate JSON.
- Keep discussing (button or simply typing) gives the model the current plan + rules: revise and re-offer the complete draft, keep unmentioned parts, new plan only if the goal changed.
- "Was this task successful?" sits inside the composer: Yes (new chat with summary) / No / Keep working; Esc and 1–3 keys.
- Working-notes card text slightly larger.

## 0.16.7

- Finalize failures are recoverable: if finalizing fails (gateway down, 503, all models failed, bad JSON, stopped), the hidden finalize request is removed from the chat history, the draft is restored, and the draft card shows the reason with "Try again" and "Keep discussing". Before, the draft vanished with no button, and the leftover finalize request made the next message answer it as raw JSON.
- Typing "finalize" / "finalize the plan" / "ok finalize it now" while a draft is open does exactly what the Finalize Plan button does (instead of being blocked or sent as a chat message). Longer messages ("finalize but change step 2…") still go to the model.
- Safety net: in Plan mode, a reply that is just a stage-plan JSON is turned into the stage plan card (Review stages → pick models → approve) and the answer text is replaced with a one-line summary, instead of dumping JSON.

## 0.16.6

- Plan mode can run commands. Three tiers, decided per call:
  - inspection commands (git status/log/diff/show/ls-files/check-ignore/branch/blame, ls/dir/cat/grep/find/wc, `--version`, `tsc --noEmit`, `node --check`, `npm ls/outdated/why`; every segment of a chain must be one) run under the normal terminal settings;
  - commands that change files, git state or packages (git add/commit/rm/reset/pull/push/checkout/stash…, rm/mv/cp/mkdir, `>` redirects, `sed -i`, tee, installs, `find -delete`, `xargs rm`, kill…) are refused with the reason, and the model is told to put them in the plan. `npm run X` / pnpm / yarn / bun are checked against what script X runs, so `npm run git` (reset --hard) is refused;
  - anything else (tests, `node x.js`, scripts, `git remote -v`) can run arbitrary code, so Plan mode always asks first, even with auto-approve on ("Allow this session" still works).
- Plan prompt says so; Build mode prompt unchanged (11,977 chars).

## 0.16.5

- New read-only `git_info` tool (all modes, including Plan mode): status, tracked (ls-files), ignored (check-ignore with the matching rule), log, diff, show, branches. Runs git directly with no shell, only these subcommands, validated refs/paths after `--`, no optional index locks, no external diff drivers, never `remote -v`. Plans about git no longer have to be guessed from the user's wording.
- Plan check before any plan is shown (Judgment section, referenced from Plan mode): complete (find the whole set of affected things, not just what the user named), safe in order (walk the steps against files, git and the scripts the user runs; catch steps that undo each other or lose data, and missing commit/push/restart/rebuild steps). Prompt trimmed elsewhere to stay under 12,000 characters.
- Repo: runtime data files (`data/gateway-logs.json`, `data/mode.json`, `data/memory-archive.json`, `data/last-claude-error.json`, `workspace-map.md`) are ignored, after the user untracked them in 22cfbf8.

## 0.16.4

- File paths anywhere Kairo shows them are tappable text that opens the file in the editor: answers (including inline code), the review overview, draft and finalized plan steps, and working notes. `path:42` jumps to the line, `path:12-35` selects the range, and dotfiles like `.gitignore` are recognised. If the exact path doesn't exist but one workspace file ends with it, that file opens. URLs, code blocks and names like "Node.js" are left alone.
- Gateway: the memory archive recreates the `data/` folder if it is missing (logs and mode already did).

## 0.16.3

- Working notes stream smoothly: the card is updated in place (only the growing line changes, new lines are appended) instead of being rebuilt every frame, which replayed each line's entrance animation and made the card blink.
- Stream-failure retries show a lasting notice in the chat ("The model's reply was rejected (…). Retrying with the backup model (attempt 1 of 2)…") instead of a toast that vanished in a second. If every model fails, the turn ends with a readable error and a Continue button.
- Gateway (Cohere only): tools with a required parameter are sent with `strict: true` on Cohere's compatibility endpoint, so Command A+ can only call tools that exist with valid arguments (Cohere's own fix for "all generated tool calls were hallucinated"). Tools without a required parameter stay non-strict; above Cohere's 200-field limit strict is skipped; if a model refuses strict, the request is resent without it and the model is remembered until restart. `COHERE_STRICT_TOOLS=0` turns it off. Other providers are unchanged.

## 0.16.2 — thinking blocks never leak into answers

- Inline thinking tags are matched loosely. `<think>`, `<Think>`, `< think >`, `&lt;think&gt;` and tags with invisible characters inside (zero-width space, BOM, word joiner…) all go to the notes card, including when a tag is split across stream chunks. Previously only the exact `<think>` was recognised, so a model that wrote a variant had its whole thinking block shown as the answer.
- Ordinary text with `<` and `&` (code, HTML) is still passed through, and is only held back while it could still be the start of a tag.
- Chats saved by older versions show any raw thinking block as notes when reopened (`splitThinking`).
