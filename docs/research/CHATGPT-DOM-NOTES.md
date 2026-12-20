# ChatGPT real-page DOM notes (from user's full-page HTML capture)

Full capture: `/home/user/chatgpt-page-context-full.html` (copy of uploads/New Text Document.txt, 832 KB).
Page state captured: "Context window full" banner visible + Send greyed out.

## Context-window-full banner (what Kairo 0.16.71 taps)

```html
<aside aria-live="polite" class="@container ..." role="status" style="opacity: 1; transform: none;">
  <div class="flex min-w-0 grow flex-col ...">
    <div class="flex min-w-0 flex-col gap-1">
      <h3 class="font-semibold">Context window full</h3>
      <div class="izhOpC9x">Start a new chat with an automatic summary of this conversation, or upgrade to continue here with more context available in every chat.</div>
    </div>
    <div class="flex ...">
      <button type="button" class="no-drag ...">New chat</button>
      <button type="button" class="no-drag ..." id="_r_a1_"><svg .../>Upgrade to Plus</button>
    </div>
  </div>
</aside>
```

- Trigger match: `aside[role="status"]` + `h3` innerText exactly `Context window full` + exactly ONE button with text `New chat` (usable) — driver scans ALL asides; sidebar "New chat" texts (5 elsewhere in page) are outside the aside, safe.
- "New chat" button: plain text, no id. "Upgrade to Plus": has svg + text (innerText still clean), dynamic id `_r_a1_` — unusable as selector.

## Greyed-out Send button (context-full state)

```html
<button type="submit" class="cursor-interaction ... opacity-50"
  aria-disabled="true" aria-label="Send" data-composer-primary-action="" data-state="closed">
  <svg ... class="icon-primary-action">…arrow-up path…</svg>
</button>
```

- Greyed = `aria-disabled="true"` + class `opacity-50` — **NO `disabled` attribute at all**. Driver checks both ✓.
- Icon is the arrow-up here; per user, icon is a square while generating (useful if `stopObserved:false` ever appears — compare svg/icon classes).

## Composer (matches driver selectors)

- Form: `<form class="relative flex flex-col gap-2" data-composer-placement="thread" data-chatgpt-composer="" data-thread-find-composer="true">` — Send lives inside ✓.
- Attachments container: `<div data-composer-attachments="" data-composer-spacing="flush">` ✓.
- Editor: `<div contenteditable="true" aria-multiline="true" role="textbox" class="ProseMirror" data-composer-markdown="" aria-label="Ask ChatGPT">` ✓.
- File inputs (hidden): `aria-label="Attach files"`, "Attach photos", "Attach photos or videos", "Take a photo".
- Other `role="status"` nodes are `div.sr-only` (not `aside`) — never match the banner selector.

## Future

User (2026-12-19): "we would be moving to deepseek soon" — Kairo may target DeepSeek chat instead of ChatGPT; different DOM, will need a new capture like this one and a new driver target.
