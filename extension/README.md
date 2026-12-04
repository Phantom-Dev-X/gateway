# Kairo

An AI coding agent for VS Code, powered by the local Studio Index Gateway (`http://localhost:4000`). Start the gateway before using the extension.

## Using Kairo

- **Build / Plan.** Switch modes at the top. Plan mode is always read-only. In Build mode Kairo reads freely. Before changing files it proposes a plan, and it waits for your approval unless *Auto-approve file edits* is on. Read-only plans continue on their own.
- **Models.** **Optus** handles fast analysis and coordination, **Sonnet** reasoning and implementation, and **ICO** focused tasks and verification. The chip under the toolbar shows which model is answering right now.
- **Plan flow.** Describe the task in Plan mode. Kairo investigates and shows its findings and a draft. **Finalize Plan** splits the draft into stages; choose a model for each stage, then press **Approve Plan**. The execution view then shows overall and per-stage progress, the current activity and a log. Stages run in order; each changed JS file gets a syntax check, and a final read-only review covers everything.
- **Terminal.** Every command appears on a card before it runs. Choose **Run once**, **Allow this session** or **Reject**, and the real output streams into the card. Destructive commands such as `rm -rf`, `git reset --hard` and force pushes always ask while *Always confirm destructive actions* is on.
- **Questions.** When Kairo needs a decision it asks with options plus a custom answer. Both the question and your answer stay in the chat history.
- **History.** Conversations are saved per workspace and survive restarts. Open them from the history button. **Files & diffs** lists the files changed in the current chat, grouped by request.
- **References.** `path:line` references in replies open the file at that line. Code blocks have a Copy button. Token usage appears next to the composer when the provider reports it.

## Settings (user settings only)

| Setting | Default | |
|---|---|---|
| `kairo.gatewayUrl` | `http://localhost:4000` | Gateway address |
| `kairo.model` | `OPUS` | Default model (`OPUS` = Optus, `SONNET`, `HAIKU` = ICO) |
| `kairo.autoApprove.reads` | `true` | Read/search without asking |
| `kairo.autoApprove.edits` | `false` | Plans that change files start without waiting |
| `kairo.autoApprove.terminal` | `false` | Run commands without a per-command approval |
| `kairo.confirmDestructive` | `true` | Always confirm risky commands |
| `kairo.customInstructions` | `""` | Extra instructions added to every request |
| `kairo.visionProvider` | `groq` | `groq`, `openrouter` or `cloudflare` for image descriptions |

Permissions are read from **user** settings only, so a cloned repository's `.vscode/settings.json` cannot switch approvals off. Mutations need a trusted workspace. Turning on terminal auto-approve, or turning off destructive confirmation, asks for confirmation first.

**Warning:** shell commands can run arbitrary code, change files, read secrets and use the network. Enable terminal auto-approve only in an environment you trust.

## Code layout

```
src/
  extension.ts           activation + commands
  shared/                protocol (host ⇄ webview messages), models
  host/                  view provider, config, chat store, attachments, webview HTML, paths
  gateway/               HTTP/SSE client, reasoning parser
  agent/                 agent loop, prompts, plans, permission gate, stage checkpoints
  tools/                 tool definitions, executors, shell runner
  webview/
    core/                state, DOM helpers, markdown, toast, view switching, host bridge
    chat/                transcript, composer, welcome, replay, tool labels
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
