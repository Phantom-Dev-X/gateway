# Kairo

An AI coding agent for VS Code, powered by the local Studio Index Gateway (`http://localhost:4000`). Start the gateway before using the extension.

## Using Kairo

- **Build / Plan.** Switch modes at the top. Plan mode is always read-only. In Build mode Kairo reads freely. Before changing files it proposes a plan, and it waits for your approval unless *Auto-approve file edits* is on. Read-only plans continue on their own.
- **Models.** **Optus** handles fast analysis and coordination, **Sonnet** reasoning and implementation, and **Haiku** focused tasks and verification. The chip under the toolbar shows which model is answering right now.
- **Plan flow.** Describe the task in Plan mode. Kairo investigates and shows its findings and a draft. **Finalize Plan** splits the draft into stages; choose a model for each stage, then press **Approve Plan**. The execution view then shows overall and per-stage progress, the current activity and a log. Stages run in order; each changed JS file gets a syntax check, and a final read-only review covers everything.
- **Terminal.** Every command appears on a card before it runs. Choose **Run once**, **Allow this session** or **Reject**, and the real output streams into the card. Destructive commands such as `rm -rf`, `git reset --hard` and force pushes always ask while *Always confirm destructive actions* is on.
- **Questions.** When Kairo needs a decision it asks with options plus a custom answer. Both the question and your answer stay in the chat history.
- **History.** Conversations are saved per workspace and survive restarts. Open them from the history button.
- **Changed files.** Lists every recorded change, for this chat or the whole workspace, grouped by request (Kairo) or editing session (you). Click a file for a side-by-side diff. **Revert** undoes a group or a file but leaves files that were edited again later. Every revert and restore can be undone.
- **Rewind.** Each request has a rewind menu: go back to before or after it, for **chat and files**, **chat only** or **files only**. Files come back exactly as they were at that moment. If you edited them since, Kairo lists those files and offers **Keep my edits**. Old restore points are pruned by the history settings; pruned points can rewind the chat only.
- **Kairo and your edits.** Kairo can list and diff recorded changes (including the edits you made since its last change), undo its own changes, and search archived conversation. It will not overwrite a file you changed since it last read it.
- **Workspace map.** A new chat offers to map the project (read-only, only when you press **Analyze workspace**). The map covers folders and feature areas, entry points, APIs and services, scripts and test commands, and conventions. It is saved in VS Code's workspace storage and reused by every chat, so Kairo goes straight to the right files. It refreshes quietly in the background when the structure changes. **Export workspace map (.md)** gives you a handoff file for another AI.
- **Long chats** are archived automatically: the latest 7 requests stay in the conversation; older ones leave the context but stay searchable, and Kairo recalls them when needed.
- **Task done?** After a request, Kairo asks whether the task is finished. **Yes** starts a new chat with a short summary of the old one.
- **References and copying.** `path:line` references in replies open the file at that line. Messages and code blocks have a Copy button.
- **Tokens.** The label next to the composer shows the last response's tokens and how full the context is. Click it for this chat's totals and the tokens left today per provider (summed over its keys) and per model tier, as reported by the gateway.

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
| `kairo.visionProvider` | `groq` | `groq`, `openrouter` or `cloudflare` for image descriptions |
| `kairo.history.recordHumanEdits` | `true` | Record your saves in the change history |
| `kairo.history.maxCheckpoints` | `200` | Restore points kept before older ones are sealed |
| `kairo.history.maxDays` | `30` | Age after which restore points are sealed |
| `kairo.history.maxStorageMB` | `300` | Disk budget for stored file versions |
| `kairo.archive.keepRequests` | `7` | Latest requests kept in the conversation; older ones are archived (recallable) |
| `kairo.archive.thresholdTokens` | `0` | Archive earlier if the kept requests exceed this size (0 = 85% of the model's context) |
| `kairo.workspaceMap.autoRefresh` | `true` | Refresh the saved workspace map in the background |
| `kairo.askTaskComplete` | `true` | Ask "Is this task done?" after a request |

History lives in VS Code's workspace storage, not in your repository. Gateway budgets for providers that report no limits: `PUT http://localhost:4000/api/usage/budgets/<provider>` with `{"tokensPerDay": 1000000}`.

Permissions are read from **user** settings only, so a cloned repository's `.vscode/settings.json` cannot switch approvals off. Mutations need a trusted workspace. Turning on terminal auto-approve, or turning off destructive confirmation, asks for confirmation first.

**Warning:** shell commands can run arbitrary code, change files, read secrets and use the network. Enable terminal auto-approve only in an environment you trust.

## Code layout

```
src/
  extension.ts           activation + commands
  shared/                protocol (host ⇄ webview messages), models
  host/                  view provider, config, chat store, attachments, webview HTML, paths,
                         history (change history + AI history tools), turns (rewind/archive math),
                         workspaceMap (saved map service + workspace_map tool)
  workspace/             workspace walker, scanner (local facts), map writer (Markdown + AI overview)
  store/                 blob store, change log + checkpoints, search index, archive, diff
  gateway/               HTTP/SSE client, reasoning parser
  agent/                 agent loop, prompts, plans, permission gate, stage checkpoints
  tools/                 tool definitions, executors, shell runner
  webview/
    core/                state, DOM helpers, markdown, toast, view switching, host bridge
    chat/                transcript, composer, welcome + workspace map card, replay, tool labels
    cards/               question, terminal, approval, plan cards
    views/               toolbar, settings, stage review + execution, files, history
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
