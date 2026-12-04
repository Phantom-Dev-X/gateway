import { $, el, esc } from "../core/dom";
import { onPlanLock, state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import type { Attachment } from "../../shared/protocol";

/** Text box, send/stop button, attachments and drag & drop. */
export function initComposer(onSend: (text: string) => void) {
  const input = $<HTMLTextAreaElement>("#promptInput");
  const grow = () => { input.style.height = "auto"; input.style.height = `${Math.min(160, input.scrollHeight)}px`; };
  input.addEventListener("input", grow);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  $("#sendButton").addEventListener("click", () => (state.busy ? send({ type: "stop" }) : submit()));
  $("#attachBtn").addEventListener("click", () => send({ type: "attachImage" }));
  $("#contextBtn").addEventListener("click", () => send({ type: "attachActiveFile" }));

  function submit() {
    const text = input.value.trim();
    if (!text && !state.attachments.length) return;
    if (state.busy) { toast("Kairo is still working — press Stop first"); return; }
    if (state.awaitingPlan) { showPlan(); return; }
    onSend(text || "Please look at the attached file(s).");
    input.value = "";
    grow();
  }

  // While a plan waits for a choice (Finalize / Keep discussing / Approve…), the text box is locked:
  // the user must pick on the plan card. "Go to plan" scrolls to it; if no plan buttons exist any
  // more (a stale state), the same button unlocks the text box so the user is never stuck.
  let savedPlaceholder = "";
  let lockBar: HTMLElement | null = null;
  const pendingPlanButtons = () => Array.from(document.querySelectorAll<HTMLElement>(".draft-actions button, .approval-actions button, #discussPlanBtn")).filter((b) => b.offsetParent !== null);
  function showPlan() {
    const btn = pendingPlanButtons().at(-1);
    if (!btn) { state.awaitingPlan = false; input.focus(); return; }
    btn.scrollIntoView({ block: "center", behavior: "smooth" });
    const card = btn.closest<HTMLElement>(".draft-card, .approval-card, .result-block, .stageplan") || btn;
    card.classList.remove("plan-attention"); void card.offsetWidth; card.classList.add("plan-attention");
  }
  onPlanLock((locked) => {
    const composer = input.closest<HTMLElement>(".composer");
    lockBar?.remove(); lockBar = null;
    composer?.classList.toggle("plan-locked", locked);
    input.disabled = locked;
    if (locked) {
      savedPlaceholder = input.placeholder;
      input.placeholder = "Choose an option on the plan above to continue";
      lockBar = el("div", "plan-lock");
      lockBar.innerHTML = `<span>Pick an option on the plan to continue</span><button type="button" class="plan-lock-go">Go to plan ↑</button>`;
      lockBar.querySelector("button")!.addEventListener("click", showPlan);
      composer?.prepend(lockBar);
    } else if (savedPlaceholder) {
      input.placeholder = savedPlaceholder;
      savedPlaceholder = "";
    }
  });

  // Drag & drop files onto the composer.
  const wrap = $("#composerWrap");
  const overlay = $("#dropOverlay");
  let depth = 0;
  wrap.addEventListener("dragenter", (e) => { e.preventDefault(); depth++; overlay.hidden = false; });
  wrap.addEventListener("dragover", (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; });
  wrap.addEventListener("dragleave", (e) => { e.preventDefault(); depth = Math.max(0, depth - 1); if (!depth) overlay.hidden = true; });
  wrap.addEventListener("drop", (e) => {
    e.preventDefault(); depth = 0; overlay.hidden = true;
    const files = e.dataTransfer?.files;
    if (files?.length) {
      for (const f of Array.from(files)) {
        const p = (f as any).path;
        if (typeof p === "string" && p) send({ type: "attachDropped", path: p });
        else readInBrowser(f);
      }
      return;
    }
    // Files dragged from the VS Code explorer arrive as URIs.
    const uris = (e.dataTransfer?.getData("text/uri-list") || "").split(/\r?\n/).filter((u) => u.startsWith("file:"));
    for (const u of uris) send({ type: "attachDropped", path: decodeURIComponent(u.replace(/^file:\/\//, "")).replace(/^\/([a-zA-Z]:)/, "$1") });
  });
}

function readInBrowser(f: File) {
  if (f.size > 2 * 1024 * 1024) { toast(`${f.name} is too large to attach`); return; }
  const reader = new FileReader();
  reader.onload = () => addAttachment({ name: f.name, content: String(reader.result || ""), kind: /^image\//.test(f.type) ? "image" : "text" });
  if (/^image\//.test(f.type)) reader.readAsDataURL(f); else reader.readAsText(f);
}

export function addAttachment(a: Attachment) {
  if (state.attachments.some((x) => x.name === a.name && x.content === a.content)) return;
  state.attachments.push(a);
  renderAttachments();
}

export function clearAttachments() {
  state.attachments = [];
  renderAttachments();
}

function renderAttachments() {
  const row = $("#attachRow");
  row.hidden = !state.attachments.length;
  row.innerHTML = "";
  state.attachments.forEach((a, i) => {
    const chip = el("span", "attach-chip", `${a.kind === "image" ? `<img src="${esc(a.content)}" alt="">` : "📎"}<span>${esc(a.selection ? `✂ ${a.name}` : a.name)}</span><button title="Remove" aria-label="Remove">×</button>`);
    chip.querySelector("button")!.addEventListener("click", () => { state.attachments.splice(i, 1); renderAttachments(); });
    row.appendChild(chip);
  });
}
