# Kairo Meta AI Bridge (capture)

A **capture-only** Chrome extension for `meta.ai`. It records what the page does so we can
learn the API shape before writing a provider — the same order the DeepSeek work went in.

It does not click, type, or send anything. It taps `fetch` + `XMLHttpRequest`, snapshots the
DOM on change, and ships newline-delimited JSON to a local Kairo collector.

## Load it

`chrome://extensions` → Developer mode → **Load unpacked** → this folder.
Open `https://www.meta.ai/` and send one message.

## What gets recorded

| `kind` | Contents |
|---|---|
| `http` | method, URL, status, content-type, request headers, request body, response body (32 KB cap), duration. SSE/streaming responses keep a transcript of what arrived. |
| `dom` | composer text + length, send-button state, every message with `data-message-role` and `data-message-id`, `data-streaming-state`, `data-thinking-state`. Written on load and whenever the page changes (1.2 s throttle). |
| `note` | hook installation marker. |

**Auth is redacted by default** — `authorization`, `cookie`, `set-cookie`, `x-csrf-token`,
`x-fb-lsd`, `x-asbd-id`, `datr`, `x-crumb` are recorded as `{redacted, len, head}` (name,
length, first 8 chars) and never in full. Everything else is kept verbatim, because the
point is to see the request.

⚠️ Request bodies contain your prompts, and response bodies contain the replies. The log is
local, `0600`, and capped at 8 MB with one `.previous` generation — review it before sharing.

## Where it lands

- **Collector running** (Kairo open): `127.0.0.1:8792` → `<globalStorage>/meta-capture/meta-capture.jsonl`.
  In VS Code: **Kairo: Open Meta AI capture log**.
- **Collector closed**: records buffer in `chrome.storage.local` (4000 max) and flush when it
  comes back. The popup's **Export JSONL** works either way.

## Popup

Live counters (requests / DOM snapshots / written / buffered), **Snapshot now**, **Flush**,
**Export JSONL**, **Clear**.

## Tests

```
node --test meta-bridge/scrape.test.cjs
```

Covers the driver logic against a fake DOM, plus a selector-reality check against the saved
captures in `dom-captures/meta-ai/`.

## Known unknown

No API is confirmed yet — these captures are the first look. Until the request shape is known,
this is a UI-driving path (composer → send → read bubbles), like the ChatGPT DOM provider,
not a headless API path like DeepSeek.
