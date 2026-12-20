> **STATUS: REMOVED.** The boss/worker delegation described below no longer exists in the
> code. `deepseek-workers.ts`, `worker-sandbox.ts`, the `assign_task` / `worker_changes`
> tools and the boss/worker account roles were deleted. See
> [`docs/architecture/DEEPSEEK-ORCHESTRATION-REMOVED.md`](../architecture/DEEPSEEK-ORCHESTRATION-REMOVED.md)
> for what was removed, what stayed, and the seams left for a rebuild.
> The text below is kept as a historical record of the old design.

# DeepSeek multi-account workers (0.16.65 → 0.16.94)

The DeepSeek backend runs a **boss + worker pool**: one Chrome profile = one DeepSeek
account. The boss chat plans and delegates; worker accounts do the implementation.

## Parts

| Part | Where | What |
| --- | --- | --- |
| Extension (Kairo) | `extension/` | VS Code extension — link wizard, boss/worker tools, worker sandboxes, captcha rescue |
| DeepSeek bridge | `deepseek-bridge/` | Chrome MV3 extension — captures login, types sends into the real page, solves captcha flow |
| Headless client | `deepseek-headless/` | Direct API client + DeepSeekHashV1 proof-of-work solver (golden-vector tested) |
| Releases | `releases/` | `kairo-0.16.67+.vsix`, `kairo-deepseek-bridge-*.zip`, `kairo-deepseek-headless-0.1.zip` |

## Install (short)

1. `releases/kairo-<latest>.vsix` → VS Code → Extensions → ⋯ → Install from VSIX.
2. Unzip `releases/kairo-deepseek-bridge-<latest>.zip` → `chrome://extensions` in **each
   Chrome profile** → Load unpacked → reload the DeepSeek tab (one profile = one account).
3. Kairo panel → **Link Chrome profiles** → pick the boss profile + workers → **Start
   linking**. Each profile opens, the bridge pairs the account, the window closes itself.
   Re-running the wizard repairs/refreshes every account in place (also the fix for
   expired tokens: "Link profiles → Start linking").

## Boss / worker rules

- The boss **never** builds directly: with workers linked, file tools and `run_command`
  refuse with a delegate hint. The boss only plans, `assign_task` (incl. `revises`),
  `worker_changes` (diff/accept/reject), reads, and asks.
- Workers run each task in a **sandbox copy** of the project (`.kairo/worker-sandboxes/`);
  nothing touches real files until the boss accepts. Failed runs are flagged for the
  user's good/remove verdict.
- Captcha/token drops: the account pauses, tasks roll to the next worker (`nextConn`),
  and the rescue opens that account's **own** Chrome profile at the exact chat URL.
- Token rotation self-heals: a fresh login from the same profile refreshes the same
  account in place (device fingerprint), never a duplicate.

## Logs

Command Palette → **Kairo: Open Deepseek Log** (`deepseek-log.jsonl`). Every tool call
is logged with its account: `{"ev":"tool.exec","who":"boss"|"worker","tool":"write_file","path":"…"}`.

## Docs

`docs/research/DEEPSEEK-DOM-NOTES.md` — DeepSeek DOM/network findings, SSE protocol, headless path.
`docs/research/CHATGPT-DOM-NOTES.md` — the ChatGPT-side equivalent.
