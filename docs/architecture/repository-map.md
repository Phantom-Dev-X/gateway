# Repository map

The repo contains the VS Code extension, a local gateway server, browser bridges, and a headless DeepSeek client. Keep changes inside the owning package.

## Main areas

- `extension/src/agent/` — turn loop, plans, prompts, verification, review, continuation and context compaction.
  - `loop.ts` owns turn orchestration and tool-result handling.
  - `guidance.ts` owns reusable prompt/reminder and plan-validation helpers.
  - `loopHelpers.ts` owns small reusable stream/tool helpers.
- `extension/src/gateway/` — gateway HTTP client and model integrations.
  - `client.ts` owns gateway utility endpoints and delegates chat/completion requests.
  - `providers/` owns provider implementations and model dispatch. See its README before adding/removing a model.
- `extension/src/host/` — VS Code webview host, persistence, chat sessions and message routing.
  - `KairoViewProvider.ts` owns lifecycle and host services.
  - `messageRouter.ts` maps webview messages to host operations.
  - `chatSession.ts` contains chat session state and shared host constants.
- `extension/src/tools/` — tool schemas and execution implementations.
- `extension/src/webview/` — browser-side chat, cards, settings and views.
- `src/` — local gateway server (not the VS Code extension).
- `chatgpt-bridge/`, `deepseek-bridge/` — browser extensions; `deepseek-headless/` — headless client.
- `docs/research/` — observed browser page behavior and historical account-link notes.

## Commands

Run extension checks from `extension/`:

```sh
npm run compile
npm test
```

The extension compiler uses esbuild. `npx tsc --noEmit` is a separate strict type-check and may report existing issues outside a focused change; compare against the current baseline before attributing a type-check failure to new work.

The root `package.json` and `extension/package.json` currently describe overlapping extension workflows but are not identical. For Kairo source changes, use the `extension/` package and its lockfile; avoid copying manifest edits between them without verifying which packaging workflow owns the change.
