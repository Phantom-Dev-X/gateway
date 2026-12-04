import { $, el, esc } from "../core/dom";
import { state } from "../core/state";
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
    if (state.awaitingPlan) { toast("Answer the plan above first (approve, finalize, or keep discussing)"); return; }
    onSend(text || "Please look at the attached file(s).");
    input.value = "";
    grow();
  }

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
