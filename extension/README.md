# Kairo

An AI coding agent for VS Code, powered by the local Studio Index Gateway (`http://localhost:4000`). Start the gateway before using the extension.

## Using Kairo

- **Text size.** Settings (gear icon) → Text size has two sliders: everything in Kairo, and the working notes on their own (80–200%, saved in your user settings).
- **Continue after a failure** hands the next model the stopped attempt's working notes, what it did and the error, marked as unverified so it checks them before relying on them.
- **Teach.** The third mode (book icon). Kairo explains instead of changing anything: it reads your code, defines every new term, explains both what happens today and after a change, traces it step by step, and walks you through *how* a change would be implemented (current code → each change and why → how to test). It ends with one quick check question. When you are ready, switch to Build and say "apply it".
- **Build / Plan.** Switch modes in the input box. Plan mode is always read-only. In Build mode Kairo reads freely. Before changing files it proposes a plan, and it waits for your approval unless *Auto-approve file edits* is on. Read-only plans continue on their own.
- **Models.** **Optus** handles fast analysis and coordination, **Sonnet** reasoning and implementation, and **Haiku** focused tasks and verification. The chip under the toolbar shows which model is answering right now.
- **Plan flow.** Describe the task in Plan mode. Kairo investigates and shows its findings and a draft. **Finalize Plan** splits the draft into stages; choose a model for each stage, then press **Approve Plan**. The execution view then shows overall and per-stage progress, the current activity and a log. Stages run in order; each changed JS file gets a syntax check, and a final read-only review covers everything.
- **Terminal.** Every command appears on a card before it runs. Choose **Run once**, **Allow this session** or **Reject**, and the real output streams into the card. Destructive commands such as `rm -rf`, `git reset --hard` and force pushes always ask while *Always confirm destructive actions* is on.
- **Questions.** When Kairo needs a decision it asks with options plus a custom answer. Both the question and your answer stay in the chat history.
- **Task history.** Conversations are saved per workspace and survive restarts. The history button lists them with their state (**Running**, **Pending**, **Failed**, **Done**, **Open**), requests, files changed, tokens and cost, with a filter per state.
- **Continue.** When a request fails, you stop it, or VS Code closes in the middle of one, the chat shows **Continue**. Kairo picks the request up where it stopped (finished steps aren't repeated) as a new request with its own rewind point.
- **Changed files.** Lists every recorded change, for this chat or the whole workspace, grouped by request (Kairo) or editing session (you). Click a file for a side-by-side diff. **Unreviewed** shows only Kairo's changes you haven't opened yet (marked with a dot); opening a diff or pressing ✓ marks them reviewed. **Revert** undoes a group or a file but leaves files that were edited again later. Every revert and restore can be undone.
- **Rewind.** Each request has a rewind menu: go back to before or after it, for **chat and files**, **chat only** or **files only**. Files come back exactly as they were at that moment. If you edited them since, Kairo lists those files and offers **Keep my edits**. Old restore points are pruned by the history settings; pruned points can rewind the chat only.
- **Kairo and your edits.** Kairo can list and diff recorded changes (including the edits you made since its last change), undo its own changes, and search archived conversation. It will not overwrite a file you changed since it last read it.
- **Workspace map.** A new chat offers to map the project (read-only, only when you press **Analyze workspace**). The map covers folders and feature areas, entry points, APIs and services, scripts and test commands, and conventions. It is saved in VS Code's workspace storage and reused by every chat, so Kairo goes straight to the right files. It refreshes quietly in the background when the structure changes. **Export workspace map (.md)** gives you a handoff file for another AI.
- **Plan check.** After carrying out an approved plan, Kairo compares what actually changed with the plan's files. Missing files or changes outside the plan show on a card, and Kairo follows up once to finish, explain or undo them. Your own edits are never treated as mistakes.
- **Code index.** Kairo keeps an index of the workspace's code in memory and updates it as files change, so searching never re-reads the disk:
  - Finding a definition (`find_symbol`) returns the exact line range, plus the code for a clear match.
  - `search_files` accepts pasted code even with different indentation, and finds the closest block when the code was changed a bit.
  - `search_code` ranks code by descriptive words.
  - It respects `.gitignore`. **Kairo: Rebuild Code Index** rebuilds it and shows its size.
  - **Code in one call:**
    - `search_files` can return lines around each match (`before`/`after`), or each match's whole function/component, class or file (`expand`). `dir` can be one file.
    - `read_file` reads any interval: a definition by name (`symbol`), N lines around a line, the whole function or class around a line, or the whole file. Very large reads stop at about 50k characters and say exactly where to continue.
  - **While the index is building** (the first seconds after startup), plain searches use ripgrep, the engine behind VS Code's Find in Files. VS Code ships it, so it works on every OS with no install and no terminal approval.
- **Project rules.** Put your repository's conventions, commands and gotchas in `AGENTS.md` (or `CLAUDE.md`, `.kairo/rules.md`, `.kairo/rules/*.md`, `.cursorrules`, `.github/copilot-instructions.md`, `.clinerules`) at the workspace root, and Kairo follows them in every request. Keep it short; up to 6,000 characters are included. Kairo also sees your git branch and uncommitted files.
- **Long chats** are archived automatically: the latest 7 requests stay in the conversation; older ones leave the context but stay searchable, and Kairo recalls them when needed.
- **Task done?** After a request, Kairo asks whether the task is finished. **Yes** starts a new chat with a short summary of the old one.
- **Voice input.** The microphone button next to Send records your speech (tap again to finish, Esc cancels) and puts the text in the box for you to check. It is offline and English-only: the gateway records the microphone and transcribes with Parakeet, so download the speech model once in the gateway dashboard (Connect Clients → Voice input). Until then, Windows' built-in recogniser is used (offline, less accurate).
- **Page screenshots.** When Kairo reads a web page with screenshots (fetch_url), the captured sections appear as thumbnails in the chat; click one to see it full size.
- **References and copying.** `path:line` references in replies open the file at that line. Messages and code blocks have a Copy button.
- **Tokens.** Like Roo Code, Kairo shows only what this chat used: the bar above the conversation shows input ↑, output ↓, cache reads, how full the context window is and the cost. Click it for details, and open **Token usage** for totals by request and by model. Each reply's footer shows that request's tokens. Cost appears only when the provider reports it (OpenRouter) or you set `kairo.usage.prices`. Provider quotas aren't shown, since providers don't report them reliably; the gateway dashboard's **Usage** tab shows the tokens used today across all clients.

## Settings (user settings only)

| Setting | Default | |
|---|---|---|
| `kairo.gatewayUrl` | `http://localhost:4000` | Gateway address |
| `kairo.model` | `OPUS` | Default model (`OPUS` = Optus, `SONNET`, `HAIKU` = Haiku) |
| `kairo.autoApprove.reads` | `true` | Read/search without asking |
| `kairo.autoApprove.edits` | `false` | Plans that change files start without waiting |
| `kairo.autoApprove.terminal` | `false` | Run commands without a per-command approval |
| `kairo.confirmDestructive` | `true` | Always confirm risky commands |
| `kairo.customInstructions` | `""` | Extra instructions added to every request |
| `kairo.history.recordHumanEdits` | `true` | Record your saves in the change history |
| `kairo.history.maxCheckpoints` | `200` | Restore points kept before older ones are sealed |
| `kairo.history.maxDays` | `30` | Age after which restore points are sealed |
| `kairo.history.maxStorageMB` | `300` | Disk budget for stored file versions |
| `kairo.archive.keepRequests` | `7` | Latest requests kept in the conversation; older ones are archived (recallable) |
| `kairo.usage.prices` | `{}` | Optional prices for cost estimates, USD per 1M tokens, keyed by part of the model name: `{"deepseek-chat": {"input": 0.27, "output": 1.1, "cacheRead": 0.07}}` |
| `kairo.archive.thresholdTokens` | `0` | Archive earlier if the kept requests exceed this size (0 = 85% of the model's context) |
| `kairo.workspaceMap.autoRefresh` | `true` | Refresh the saved workspace map in the background |
| `kairo.askTaskComplete` | `true` | Ask "Is this task done?" after a request |

History lives in VS Code's workspace storage, not in your repository.

Permissions are read from **user** settings only, so a cloned repository's `.vscode/settings.json` cannot switch approvals off. Mutations need a trusted workspace. Turning on terminal auto-approve, or turning off destructive confirmation, asks for confirmation first.

**Warning:** shell commands can run arbitrary code, change files, read secrets and use the network. Enable terminal auto-approve only in an environment you trust.

## Code layout

```
src/
  extension.ts           activation + commands
  shared/                protocol (host ⇄ webview messages), models
  host/                  view provider, config, chat store, attachments, webview HTML, paths,
                         history (change history + AI history tools), turns (rewind/archive math),
                         workspaceMap (saved map service + workspace_map tool), usage (token/cost totals),
                         codeIndex (code index service)
  workspace/             workspace walker, scanner (local facts), map writer (Markdown + AI overview)
  codeindex/             code index: symbols, structural chunks, BM25, snippet matching, tool output
                         (host/codeIndex.ts keeps it current and serves find_symbol / search_code)
  store/                 blob store, change log + checkpoints, search index, archive, diff
  gateway/               HTTP/SSE client, reasoning parser
  agent/                 agent loop, prompts, plans, permission gate, stage checkpoints, plan self-check
  tools/                 tool definitions, executors, shell runner
  webview/
    core/                state, DOM helpers, markdown, toast, view switching, host bridge
    chat/                transcript, composer, welcome + workspace map card, replay, tool labels
    cards/               question, terminal, approval, plan, plan-check cards
    views/               toolbar, settings, stage review + execution, files, task history, token usage
    styles/              design.css (reference design) + host.css (sidebar adaptations)
```

To add a feature, add a message to `shared/protocol.ts`, handle it in `host/KairoViewProvider.ts`, and add a webview module that `webview/main.ts` routes to. If it creates a saved chat entry, add a case to `chat/replay.ts`.

## Build and test

```
pnpm install
pnpm run compile        # esbuild → out/extension.js, media/main.js, media/main.css
pnpm test               # node --test tests/*.test.cjs
npx tsc --noEmit -p .
```

Images, chunks and plans are stored unencrypted on the gateway machine, in the git-ignored `data/images/`, `data/chunks/` and `data/plans/` folders. Keep the gateway bound to localhost.


### ChatGPT browser response correction

With Kairo 0.16.65 and the paired ChatGPT Chrome bridge, a fully received but invalid action/JSON response is rejected as a whole. Kairo sends the specific validation error back to the same ChatGPT conversation once, without resending the full system prompt. If the correction is invalid too, Kairo stops and reports the error. No action from either invalid response is run; earlier successful actions may remain. A transport timeout, uncertain browser send, cancellation, or disconnect is never automatically retried. Corrected actions still go through schema validation and ordinary approvals. This does not recover a response rejected before the update was installed.
