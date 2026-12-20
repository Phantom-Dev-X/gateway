# DeepSeek DOM notes (chat.deepseek.com) — from user HTML captures, 2026-12-19

Captures:
- `/home/user/deepseek-after-msgs.html` — full page, EMPTY/fresh chat (no messages yet). Title "DeepSeek - Into the Unknown", commit-id meta `4ca55477`. Page uses hashed CSS-module classes (`_27c9245`, `d29f3d7d`…) plus STABLE semantic `ds-*` design-system classes — anchor on the `ds-*` ones.
- `/home/user/deepseek-msgs-and-typed.html` — DOM fragment (`<div id="root">`…), conversation with 6 messages + text typed in the input.

## Composer (input bar)
- Textarea: `textarea[placeholder="Message DeepSeek"]` — classes `_27c9245 ds-scroll-area ds-scroll-area--show-on-focus-within ds-scroll-area--enabled d96f2d2a`, `name="search"`, `rows="2"`. Typed text is its text content.
- Autogrow mirror div right after: `div.b13855df` (duplicates typed text + trailing space).
- Bottom bar `div.ec4f5d61`:
  - Left `div._58b31c9`: two `div.ds-toggle-button[role][tabindex]` toggles — DeepThink (lottie icon) and Search (`span._6dbc175` text "Search"), `aria-pressed="false"` when off.
  - Right `div.bf38813a`: attach `div[role=button].ds-button--iconLabelPrimary.ds-button--icon.ds-button--capsule` + hidden `input[type=file][multiple]` (huge accept list). Then the SEND button.

## Send button (input non-empty state)
```html
<div role="button" tabindex="0" style="--dsl-button-height: 34px;"
  class="ds-button ds-button--primary ds-button--filled ds-button--circle ds-button--m ds-button--icon-relative-m _52c986b">
  <div class="ds-button__background"></div>
  <div class="ds-button__icon ds-button__icon--last-child"><svg width="16" height="16" …></svg></div>
</div>
```
Selector: `div[role="button"].ds-button--primary.ds-button--filled.ds-button--circle` (the `_52c986b` hash may change across builds — prefer the ds-* classes). Note: NO real `<button>` elements anywhere — everything is `div[role=button][tabindex=0]`.

## Message list (virtualized)
- Rows: `[data-virtual-list-item-key]` (integer keys, virtual list — keys seen 7..12).
- Each row wraps `div.ds-message` (all messages).
- **Assistant rows contain** `div.ds-markdown.ds-assistant-message-main-content` — SEMANTIC and stable. Content is markdown (`p.ds-markdown-paragraph`, spans). The whole reply (incl. the Kairo JSON) is text in `ds-markdown`.
- **User rows** = `div.ds-message` WITHOUT `ds-assistant-message-main-content` (extra hashed class `d29f3d7d` in this build). User text lives in hashed wrappers (`_25c7358 dafb6286` / `cd314545`); file chips show `class="e70accd6"` (filename) + `_7103a25` ("TXT 41.8KB") with a blue (#418CFF) SVG icon.
- Message hover/action row: `div[role=button].ds-button--iconLabelTertiary…ds-button--xs` with labels "Read aloud", "Usage cost" (via aria-label/title).
- Footnote `div._0fcaa63` "AI-generated, for reference only" below the conversation.

## Status: the Kairo contract WORKS on DeepSeek already
- The user pasted the Kairo system prompt ("You are the model for the Kairo coding assistant..txt", 41.8→43.5KB = prompt+history resend) and DeepSeek replied with valid Kairo protocol JSON:
  `{"status":"needs_results","message":"…","actions":[{"action":"write_file","arguments":{…}}]}`.
- So the port is mostly DOM/driving work, not contract work.

## Thought / reasoning block (capture 3: `deepseek-after-thoughts.html`, DeepThink ON)
- Collapsible header: `div._245c867._34a54ec` > `div._5ab5d64` containing an icon + `span._5255ff8._4d41763` whose text is **"Thought for 1 second"** (or "Thought for N seconds/minutes") + a chevron `div.ds-icon`.
- **The thought text stays in the DOM even when collapsed** — plain text right after the label ("The user is asking me to…"). So DOM fallback can read reasoning after completion.
- Item keys in this capture: 14, 16 (user/assistant pair; assistant has `ds-assistant-message-main-content`).
- Screenshot (image-4.png): input bar with DeepThink + Search chips (DeepThink ON = blue outline), paperclip, round blue send button `ds-button--primary.ds-button--filled.ds-button--circle` with up-arrow SVG. Send button while generating (stop state) still unknown — response finished too fast to capture.

## Streaming decision (user asked; agreed design): intercept the page's own network — NOT DOM polling
The extension CAN see the same updates the website receives. Ranked options:
1. **Page-context fetch/XHR hook (CHOSEN)** — content script injects a script at `document_start` into the page MAIN world wrapping `window.fetch` + `XMLHttpRequest`; when DeepSeek's app opens its chat stream (SSE/chunked, URL pattern to identify — POST to their api with `text/event-stream`), the hook reads `response.body.getReader()` and forwards every chunk via `window.postMessage` → content script → bridge worker → the local bridge → Kairo. Real-time thoughts + results exactly as the site receives them; no polling; works with the tab in the background; no visible side effects. DOM is then only used for typing/sending + fallback.
2. `chrome.debugger` (CDP Network) — perfect fidelity but shows a persistent "is debugging this browser" banner — bad for a daily tool; keep only as fallback.
3. `chrome.webRequest` — headers only, NO bodies — useless for reading the stream.

## Request REWRITING (agreed, 2026-12-19): same hook also edits what goes OUT
- The fetch hook sees the OUTGOING body too → it can **replace DeepSeek's wrapper/system prompt with ours** before the request leaves the page. Then DeepSeek is a bare model with OUR prompt + OUR history — no double-wrapping, smaller payload, and we tell it when/how to think (reasoning instructions live in our prompt).
- Stronger form: send our OWN message array (Kairo-managed history) through the page's fetch (reuses the user's logged-in session) instead of typing into the website and inheriting its DOM history. Kills the content-resend problem at the root for DeepSeek.
- **DeepThink per request**: a toggle when DeepSeek is selected in Kairo ("DeepThink for this request") — set on/off per request (request-body flag if the API accepts it, else flip the site's `ds-toggle-button` state before sending).

## Intelligence (user's question: "can it be as intelligent as ChatGPT")
- DeepSeek (V3/R1) is close but generally a notch below the strongest ChatGPT models on tricky multi-step agent work. With our own prompt + think-control + the JSON contract it handles most coding runs fine. Keep per-chat model choice: ChatGPT or DeepSeek.

## Usage / context-usage popover (image-5.png, the "Usage cost" button)
- "Usage cost" opens a quota popover: Cache hit / Cache miss / Output token rows + **"Context usage as of this turn: X%"** — this percentage is IN THE PAGE, so the DeepSeek adapter can read context usage directly (no guessing) and implement the wrap-up rule below.
- Observed pricing shape (Free quota): input cache-hit is ~50× cheaper than cache-miss (44,544 cached vs 163 miss on one turn) — the site resends the full prompt+history each turn and relies on server-side caching. Cutting their wrapper (request rewriting) shrinks both.
- **Context wrap-up rule (Meta AI advice, accepted 2026-12-19):** don't ride context to 100% — the model degrades ("gets dumber"); **at ~60% context usage, wrap up and start a new chat** (Kairo's DeepSeek mode must use this threshold for its context-full move; the existing auto "New chat" flow then applies).

## REQUEST-EDITING TEST — first log received (deepseek-log-2026-12-19T12-10-44-455Z.json) + analysis
- **Chat endpoint: `POST /api/v0/chat/completion`** (XHR) on chat.deepseek.com/api/v0. Response is **SSE**: `event: ready` (request_message_id/response_message_id/model_type), `event: update_session`, then `data: {"v":{"response":{… "fragments":[{"type":"THINK","content":"We",…}]}}}` — fragments stream; THINK = reasoning. Stream-tap plan confirmed viable (hook sees the whole SSE text).
- **Proof-of-work gate**: `POST /api/v0/chat/create_pow_challenge {"target_path":"/api/v0/chat/completion"}` returns `{algorithm:"DeepSeekHashV1", challenge, salt, signature, difficulty:144000, expire_after:300000}`. The client solves it and attaches the solution to the completion request. **Key: the POW targets the PATH, not the body → editing the request body in place keeps their POW valid → request rewriting is the right route** (custom crafted requests would need a POW solver).
- `POST /api/v0/chat_session/create {}` → `chat_session.id` (uuid, ttl 259200s = 3 days) — the conversation identity (URL shape to confirm).
- Noise to ignore: `gator.volces.com/list` (telemetry), `hif-*.deepseek.com/query` + `fp-it-acc.portal101.cn/deviceprofile` (fingerprinting), `fe-static…/opus-decoder…wasm` (voice).
- **Logger bug (fixed in 0.2)**: background.js storage write race (concurrent get→set) silently dropped entries — including the completion REQUEST body we need (id 40 request missing; only its response survived; id 29 request also lost). 0.2 serializes writes through a promise chain. **User must re-run the capture** (delete old extension, load 0.2 folder, send one message, download JSON) to answer the wrapper question.

## VERDICT (2nd log, 0.2 logger, 2026-12-19): the SERVER wraps — the website sends only the user's prompt
`POST /api/v0/chat/completion` request body (verbatim shape):
```json
{"chat_session_id":"8d3d32d5-…","parent_message_id":null,"model_type":"default",
 "prompt":"hey i sent the msg from input bar","ref_file_ids":[],
 "thinking_enabled":true,"search_enabled":true,"action":null,"preempt":false,
 "shumei_device_id":"…"}
```
- **No system prompt, no history in the body** — the backend holds the conversation (keyed by `chat_session_id` + `parent_message_id`) and adds its own wrapper server-side. Nothing to cut in the request. The user's guess ("it can be the backend") = CORRECT.
- **History-resend bloat does not exist here** — each send is one small prompt. The 44K-token cache hits in the usage popover are the server-side history growing.
- **`thinking_enabled` is a request field** — the DeepThink per-request toggle maps 1:1 (also `search_enabled`). No DOM toggling needed.
- `ref_file_ids` = attachments (uploaded via `/api/v0/file/upload_file`, POW-gated). `shumei_device_id` = anti-fraud fingerprint (keep as-is when rewriting).
- Session list endpoint: `GET /api/v0/chat_session/fetch_page` → past `chat_sessions` with ids + titles → per-chat saved identity. `POST /api/v0/chat_session/create` makes a new one (ttl 3 days).

### Follow-up turns CONFIRMED tiny (3rd log, same chat `8d3d32d5-…`, 3 messages)
- msg 1: `parent_message_id: null` → server ids: user=1, assistant=2
- msg 2: `parent_message_id: 2` (points at the last assistant message) → user=3, assistant=4
- msg 3: `parent_message_id: 4` → user=5, assistant=6
- **Every follow-up request = only the new prompt + the parent pointer. History NEVER travels.** (Answers the user's question: yes, the logger records each send — and each stays tiny.)
- SSE `ready` event carries `request_message_id`/`response_message_id` per turn — the ids needed to chain `parent_message_id` ourselves.
- Response includes `accumulated_token_usage` growing per turn (83 → 131) — a machine-readable context counter (alongside the "Context usage as of this turn: X%" popover) for the 60% wrap-up rule.

## SSE STREAM PROTOCOL (decoded from real capture — the bridge's decoder spec)
- `event: ready` → `{"request_message_id":N,"response_message_id":M,"model_type":"default"}` (chain ids for `parent_message_id`).
- `event: update_session` / `update_chat_status` / `title` → `{"content":"…"}` / `event: close` → stream end.
- Initial snapshot: `data: {"v":{"response":{…,"fragments":[{"id":M,"type":"THINK|RESPONSE","content":"…",…}],"accumulated_token_usage":N,…}}}`.
- Deltas are JSON-patch style: `{"p":"response/fragments/-1/content","o":"APPEND","v":" need"}`; bare `{"v":" answer"}` continues the previous `p`+`o`; `{"p":"response/fragments","v":[…]}` replaces the fragment array (THINK completes + RESPONSE fragment starts); `{"p":"response/fragments/-1/elapsed_secs","o":"SET","v":0.34}`; `{"p":"response/status","o":"SET","v":"FINISHED"}`.
- `{"p":"response","o":"BATCH","v":[{"p":"accumulated_token_usage","v":83},{"p":"quasi_status","v":"FINISHED"},{"p":"usage_breakdown","v":{…,"footer":{"text":"Context usage as of this turn: 0%","progress":0.00008…}}}]}` — **context usage arrives in the stream** (footer text + progress fraction) → the 60% wrap rule reads directly from here.
- Fragment kinds: **THINK** (reasoning) and **RESPONSE** (the answer). Token-by-token APPENDs to the last fragment (`-1`).

## HEADLESS PATH — CONFIRMED (2026-12-19): the request CAN be recreated outside Chrome
- **Auth**: `authorization: Bearer <token>` where the token lives in the page's **`localStorage.userToken`** (NOT cookies). The Batch-1 extension harvests it; Chrome is needed only when the token dies (re-login). Also `ds_session_id` cookie + constant headers: `x-device-id` (uuid), `x-client-bundle-id: com.deepseek.chat`, `x-client-platform: web`, `x-client-version: 2.10.2`, `x-client-locale`, `x-client-timezone-offset`, and `x-hif-leim` (device fingerprint token, constant — captured values reusable).
- **POW = DeepSeekHashV1 (verified against published golden vectors, exact match)**: Keccak-f[1600] sponge with SHA3-256 params (rate 136, pad `0x06…0x80`, digest 32B) but **permutation rounds 1..23 (round 0 skipped)**. Puzzle: prefix = `${salt}_${expire_at}_`; find nonce ∈ [0, difficulty) with `hash(prefix + nonce) == challenge` (issuer pre-picks the nonce; exact-match search, NOT leading-zeros). Solution header: `x-ds-pow-response` = base64(JSON `{algorithm, challenge, salt, answer, signature, target_path}`) — matches captured samples (answers 47433–96302 < 144000). Fresh single-use challenge per request via `POST /api/v0/chat/create_pow_challenge {"target_path":"/api/v0/chat/completion"}`; ~35–50ms to solve in native, fine in Node.
- **Backend flow (no Chrome)**: create session → pow challenge → solve → `POST /api/v0/chat/completion` (body + headers above) → decode the SSE with our tested decoder.
- **Error/risk codes** (from community reimplementations): `40300 MISSING_HEADER`, `40301 INVALID_POW_RESPONSE`, `40303 CHALLENGE_REQUIRED` (occasional hCaptcha → solve in browser), "Messages too frequent" rate limit (≥2s between messages), empty stream if a POW answer is reused. Unofficial API — DeepSeek can change it; keep the Batch-1 Chrome bridge as login/repair/fallback.
- Login token is long-lived (user never logged out) but not immortal; **chat sessions expire after 3 idle days** (`ttl_seconds: 259200`) — the 60% wrap happens sooner anyway.
- Golden test vectors for the hash: `a40318e6b7af56bf27cf_1790959021012_58595 → 168efa309e5a73033fc82dde4333bbc6515da440ef961574f73f99cbe7b397ad`, `0b846826f9b7ab6000f6_1790959592240_44460 → ab9178c48249ac301272e3e24b9a5aef207e593add3003bfd7a8fb8abb572079`.
- **Plan update**: Batch 2 = headless client in the local bridge (pow solver + session/completion + our SSE decoder + token harvest button in the Batch-1 extension); Batch 3 unchanged (memory/60% wrap/drop-repair).
- **Design decision:** drive the FREE website endpoint (accept their server-side wrapper — it's tuned for their model), send our own compact per-turn prompt + `thinking_enabled` per request. A pure-our-prompt setup would need the paid api.deepseek.com (own key, message arrays) — keep as an optional later path.
- **Pointer + small message is the chosen request design** (user question, settled 2026-12-19): the endpoint only accepts ONE `prompt` string (no messages array exists), the server's conversation store + cache makes its history cheap to re-read (44K tokens cached at ~50× cheaper than cache-miss), and the wrapper is server-side anyway. "Sending our own history" would only mean stuffing it into one giant prompt string — bigger, slower, breaks caching. The model itself is stateless each turn; the SERVER re-reads it the notebook (wrapper + history + new prompt) every time — that is the memory. Kairo's safety net: our own mirror + handover at 60% wrap + id-chain repair if their side drops messages.

## Still needed (nice-to-have)
1. Send button's stop state while generating (runtime discovery OK — optional capture).
2. Conversation URL shape (for per-chat saved URLs) — copy the address bar of a live chat, or we discover it at runtime from `location.href` after a send.

## Open questions for the port
- Conversation URL shape (is it /chat/<id> like ChatGPT's /c/<id>?) — needed for the per-chat saved-URL flow.
- DeepThink (R1) toggle presence/state must be preserved per chat.
- Stop control while generating (must map to the terminal/stop UX expectations).
