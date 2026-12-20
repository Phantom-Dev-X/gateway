# DeepSeek orchestration — removed, ready to rebuild

The **boss/worker multi-account delegation** layer has been removed. This note records
what went, what deliberately stayed, and which seams a new design should attach to.

## What was removed

| Removed | Was |
|---|---|
| `src/gateway/deepseek-workers.ts` (285 lines) | `runWorkerTask` step loop, `startWorkerJob` background dispatch, the `workerJobs` registry, `setWorkerReportHandler`, `WorkerJob` / `WorkerReport` |
| `src/tools/worker-sandbox.ts` (144 lines) | `createWorkerSandbox`, `collectSandboxChanges`, `diffChange`, `applySandboxChanges`, `discardSandbox`, `workerSandboxDir`, `purgeStaleSandboxes` |
| `assign_task` tool | Boss → worker dispatch (named worker, `wait`, `revises`) |
| `worker_changes` tool | Boss diff / accept / reject of sandboxed work |
| Boss gate in `tools/index.ts` | Blocked direct file/command work whenever a "worker" account was linked, forcing delegation |
| BOSS RULE prompt block | Injected into `chatgpt-prompt.cjs` and the DeepSeek `formatFooter` when `assign_task` was offered |
| `role: "boss" \| "worker"` | Account field, `bossId()`, `setRole()`, link-wizard Boss/Worker radios, "Boss"/"Worker" UI labels, `dsLinkToken.role` |
| `sandboxRoot` run-context seam | Path resolution override that redirected tools into a sandbox copy |

## What deliberately stayed

These are neutral infrastructure, needed for DeepSeek to work at all, and useful to any
future design:

- **`deepseek.ts`** — the core: PoW solver, JSON-patch SSE decoder, prompt builder
  (full / delta / wrap), per-chat session + chain state, localhost bridge server
  (ports 8787–8791), captcha rescue via Chrome. Untouched.
- **`deepseek-accounts.ts`** — the account registry: `upsert` (with device-fingerprint
  matching and ghost-duplicate repair), `conn` (one connection per account, namespaced
  persistence), `list`, `get`, `relabel`, `setProfile`, `replaceByLabel`, `pause`,
  `resume`, `touch`, `pick` (least-recently-used healthy account), and the new
  `primaryId()` fallback identity.
- **`deepseek-reply.ts`** — `parseDeepSeekActionReply`, split out of the deleted workers
  module so the JSON-contract / DSML parser survives as one shared validator.
- **`deepseek-provider.ts`** — the `ModelProvider` adapter.
- **The Chrome bridge** (`deepseek-bridge/`) — login harvesting, the localhost queue,
  captcha rescue, the "paste & continue" button.
- **The multi-account pool itself** — still collects one account per Chrome profile.

## Seams for a new design

1. **`DeepSeekAccountPool`** (`src/gateway/deepseek-accounts.ts`) — the registry is the
   place to attach any new role/assignment model. It exposes per-account connections and
   a health-aware picker; nothing above it assumes roles today.
2. **`parseDeepSeekActionReply`** (`src/gateway/deepseek-reply.ts`) — one validated
   entry point for "model reply → action list", independent of who issued the request.
3. **`DeepSeekConnection.turn()`** — a single, abortable, streaming model turn. Any
   orchestration can drive it directly without the old sandbox/pacing assumptions.
4. **`deepseekConnection.onLogin` / `onFallbackNeeded`** — host hooks that already fire on
   pairing and on captcha rescue. A new scheduler can subscribe here instead of the old
   `deepseekAccounts.onFallbackNeeded` shim (still present, still wired).
5. **`executeTool(name, args, …)`** (`src/tools/index.ts`) — the tool entry point is back
   to being role-free. If a future design needs to route tool execution per agent, wrap it
   rather than re-adding a global gate.

## Notes for whoever rebuilds it

- The old design's central constraint was real and worth remembering: hammering one
  DeepSeek account trips its bot detection and invalidates the token, which is why work
  was spread across accounts. Any new design still needs **load spreading** and
  **captcha rotation** (the old `nextConn` contract: swap account, carry the conversation,
  never lose the task memory).
- The old sandbox was the only thing that made worker edits safe to review. If a new
  design lets more than one agent write files, it needs an equivalent staging step —
  that requirement did not go away with the code.
- `assign_task` / `worker_changes` were also declared in `TOOL_DEFS`, `MUTATING_TOOLS`
  and `TOOL_EXAMPLES`. Any re-introduction must touch all three or the tool will parse
  but never dispatch.
