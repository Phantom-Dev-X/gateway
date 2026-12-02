# Studio Index Coder

A VS Code coding sidebar for the local Studio Index Gateway. This build requires the accompanying updated gateway: its chunk/memory APIs, staged-plan API and Groq stage routing must be installed together with the extension.

## Approve and run a staged plan

1. Open a **trusted** workspace, start the updated gateway, and configure an active Groq key.
2. In Plan mode, discuss the task. When the AI has prepared an actionable draft, it should present the draft and ask whether you want to finalize it. Answer **Yes, finalize** to create the structured plan in the background. If the model does not offer the question, ask it to prepare an actionable draft plan and offer to finalize it.
3. Review the readable stages in chat and answer **Approve and start** to execute. Finalizing alone does not start it. If you discuss changes instead, create and approve a new plan.
4. Stages run sequentially with a fresh conversation and the previous cumulative receipt. Each stage is routed to the matching Groq model. If Groq or the model is unavailable, or a request exceeds its limits, the plan pauses; it does not silently switch to another provider.
5. Successful file changes are checked. JS/CJS/MJS files get `node --check`, which parses without executing the file; other files only get an existence check. A final read-only AI review looks for integration conflicts. A pass is not a guarantee of correctness—review the diff and run project-specific tests yourself.

The model cannot edit outside the exact files named in the approved stage through the extension's file tools, including via an escaping symlink. Plan mode and final review are always read-only. By default, model-proposed shell commands require separate approval in Build mode, even for an approved plan. To opt in to automatic shell commands, click **Auto shell OFF** in the sidebar and confirm the warning, or open VS Code **User Settings**, search for **Studio Index Coder: Auto Approve Shell Commands**, and enable it (or add `"studioIndexCoder.autoApproveShellCommands": true` to user `settings.json`). Click the button again to turn it off. The setting is off by default and cannot be enabled by workspace settings; the sidebar displays **Auto shell ON** when enabled.

**Warning:** shell commands can execute arbitrary code, delete or alter files outside the approved stage scope, access secrets and use the network. Enabling auto approval allows the model to do so without asking each time. Use it only in a trusted environment. Unsaved editor changes block writes to that file. Workspace trust is required for mutations. Checks, tool errors, interrupted streams, invalid receipts and review failures pause the plan. Review partial changes before retrying; changes are not automatically rolled back.

Receipts are limited to 10 lines and **200 UTF-8 bytes**, a conservative stricter cap than 200 tokens. The receipt is a model-generated summary, not a substitute for reading the code. Stage progress survives gateway restarts in local plan files, but this extension does not yet restore the active plan ID after a VS Code extension restart. If the extension restarts, review existing changes before starting a new plan.

## Attachments, image vision and memory

UTF-8 text files up to 2 MB can be attached. The gateway chunks and indexes sufficiently large files when `recall_memory` is available; files are not silently truncated. Binary documents such as PDFs are not extracted.

Use the image button or drop a PNG, JPEG, WebP, or GIF (max 5 MB). The extension sends the image to the configured vision provider once to generate a detailed description, then puts an image ID placeholder in the coding model's context. The coding agent can use `recall_memory` to fetch the stored description, search image descriptions with `images:keyword`, or use `inspect_image` for a precise question that needs a new vision request (identical questions are cached). When the actual image is needed as a project asset, `save_image` copies it into a new workspace file without overwriting existing files; staged-plan file scope still applies. The image is not automatically placed into your project.

In VS Code **User Settings**, `studioIndexCoder.visionProvider` can be `groq` (default, uses `qwen/qwen3.8-27b`) or `openrouter` (uses `openrouter/free`). Add an active API key for that provider in the gateway dashboard. There is no automatic provider fallback: the image is sent only to your selected provider, and missing keys, unavailable models and quota errors are reported instead of silently losing the image. The same image content reuses the cached description even if the selected provider is later changed; delete it to re-analyze. The vision provider receives your image, and its privacy and pricing policies apply. Vision descriptions may omit details and estimated colors are not exact. If the model needs missing information, re-inspection uses additional quota.

Original images and summaries are stored unencrypted on the gateway machine in git-ignored `data/images/`; chunk and plan data are similarly stored in `data/chunks/` and `data/plans/`. They persist until you delete them. `DELETE /api/images/<imageId>` removes an image and summary, or stop the gateway and remove that directory. Keep the gateway bound to localhost. The automatic image-placeholder flow is implemented for this extension; other external chat clients do not automatically use it.

## Build and test

```sh
pnpm install --frozen-lockfile
pnpm exec tsc --noEmit
pnpm test
pnpm run package
```

Install the generated `.vsix` with VS Code's **Extensions: Install from VSIX...** command. No live-provider or IDE integration test is included; the automated tests use mocked provider/VS Code behavior.

### Image follow-up approval (0.6.3)

The first image description asks for detailed layout, visible text, component styling and approximate colors, and labels uncertainty. Descriptions can still be wrong or incomplete; colors are estimates, not sampled pixels. Existing image IDs retain their older cached initial descriptions; deleting an image deletes its original and all notes, so do not delete one merely to update the description unless you accept that loss.

When the agent requests a **new** inspection, the sidebar shows the provider, the agent's reason and specific question. Deny means no re-send. Approve asks for a separate secret in a VS Code password prompt (not shown to the coding model). Set a unique random secret of at least 32 characters as `IMAGE_INSPECTION_APPROVAL_SECRET` in the gateway process environment, then restart the gateway. Enter the same secret in the prompt after approval; do not place it in the workspace or share it with the model. If the secret is missing or incorrect, HTTP re-inspection fails closed. The secret is entered for each approved new inspection. Use only a trusted local connection or properly secured HTTPS to the gateway; don't expose the admin API publicly. This is an access-control measure, not a sandbox against an AI with arbitrary shell access to the gateway process, its environment, stored images, or credentials. Auto shell approval can make such access possible.

MCP clients that advertise form elicitation get their own approval prompt, and clients without it cannot request an uncached re-inspection. Client UI and elicitation must genuinely ask the user; a misbehaving MCP client could lie. Cached answers need no upload or approval. The initial description remains available by image ID; that record lists note IDs for up to ten recent follow-ups, each retrievable with `recall_memory`. For older notes use query `image_notes:<imageId>:<offset>` (start at 10, follow `nextOffset`). Image and note text may contain private information. Original images and notes persist on the gateway until deleted.

Cloudflare Workers AI is also available as `studioIndexCoder.visionProvider: cloudflare`. Add a Cloudflare API token and account ID in the gateway dashboard and accept any model license Cloudflare requires. It uses `@cf/meta/llama-3.2-11b-vision-instruct` through the Workers AI OpenAI-compatible endpoint. Cloudflare's daily free allowance is shared across Workers AI; paid-plan overages may be billed. This path is not live-provider tested. There is no automatic provider fallback.

### Repeated edit targets

`read_file` reports 1-based line numbers and a SHA-256 hash of the current disk content. For repeated exact text, `edit_file` can use a narrow start/end line range and that fresh full-file hash. The target must still match exactly once in the selected range, and the edit is rejected if the file changed or the editor is dirty. During a staged build, up to two recoverable ambiguous or stale edits may be retried after reading fresh content; other failures still pause the stage. Line numbers are not a substitute for the hash and exact text checks.

### Chat history

Click the clock/history icon in the sidebar header to browse, open, continue or delete conversations for the current workspace. The extension saves the displayed transcript and completed-turn model context in VS Code workspace state on the local extension host; it is not end-to-end encrypted and can contain chat content, tool results and attachment text. Keep secrets out of chats. Do not share the extension host's state with untrusted users. A stopped or interrupted request may not have a complete model response. Pending approvals and finalized or partially run plans are not resumed automatically when opening a chat; review changes and make a new plan. Old versions retained only one transcript: if available, the history panel offers an explicit import after warning that the transcript could belong to another workspace and that only visible user/assistant text is restored.

When an edit target is ambiguous the tool reports up to five candidate line numbers and nearby context to help the AI make a better choice. It will not silently choose the first match or use a fuzzy match; it must still use unique exact context or a fresh hash-verified line range. Stage retries remain bounded.

### Stage progress and stopping

The plan progress card lists each stage and its observed state. Stop during a question or approval cancels that request and pauses the plan. While this VS Code session remains open, choose Resume or Discuss instead. Both first try to undo verified text edits from only the unfinished stage; completed stages are kept. Resume then retries the stage from its beginning. If any file changed separately, an editor has unsaved changes, the stage ran a shell command or wrote an image asset, the completion response is uncertain, or the undo fails, automatic rollback stops and asks for manual review instead. Any applied undo can itself partially fail. Stage checkpoints are limited to UTF-8 text files of at most 2MB and live only in memory; do not restart VS Code while relying on them. Shell commands can affect arbitrary files and cannot be reliably undone. New chats and chat switching are blocked while a stage checkpoint is pending. Always review changes and back up important work. Replanning is instructed to respect completed work, but the AI's new plan still requires review and approval.

The extension uses the gateway MCP for `web_search`, `fetch_url`, and the three `ask_haiku`, `ask_sonnet`, and `ask_opus` tools. Screenshot fetches require approval and may send a screenshot to Gemini. Existing extension tools cover memory recall, image inspection and shell commands under extension safeguards; gateway MCP background-job controls and automatic `set_mode` are not exposed. Arbitrary external MCP servers are not supported. Edge and/or configured Gemini grounding must be available for actual results. The gateway routes approved execution-stage chat to Groq; normal chat and final review need a configured non-Groq chat provider. Groq vision remains separately selectable.

A plan paused by a rate limit disables Resume for 60 seconds, with a countdown. A limit may last longer; wait longer or check provider quotas if retry fails. The tool loop has no fixed step limit; use Stop to cancel.
