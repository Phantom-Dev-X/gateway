import { $, el, esc } from "../core/dom";
import { onPlanLock, state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import type { Attachment } from "../../shared/protocol";
import { syncSendButton } from "../views/toolbar";

/** Text box, send/stop button, attachments and drag & drop. */
export function initComposer(onSend: (text: string) => void) {
  const input = $<HTMLTextAreaElement>("#promptInput");
  const grow = () => { input.style.height = "auto"; input.style.height = `${Math.min(160, input.scrollHeight)}px`; };
  input.addEventListener("input", () => { grow(); syncSendButton(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  $("#sendButton").addEventListener("click", () => submit());
  $("#stopButton")?.addEventListener("click", () => stopNow());
  function stopNow() {
    // The stop takes effect at once: the button reacts immediately and the run is killed now.
    const btn = $<HTMLButtonElement>("#stopButton");
    if (btn) { btn.disabled = true; btn.title = "Stopping…"; }
    toast("Stopping…");
    send({ type: "stop" });
    setTimeout(() => { const b = $<HTMLButtonElement>("#stopButton"); if (b) { b.disabled = false; } syncSendButton(); }, 2500);
  }
  $("#attachBtn").addEventListener("click", () => send({ type: "attachImage" }));
  initVoice(input, grow);

  function submit() {
    const text = input.value.trim();
    if (!text && !state.attachments.length) return;
    // While Kairo works, the host asks where the message goes (this chat, after it — or a new chat).
    if (state.awaitingPlan && !state.busy) { showPlan(); return; }
    onSend(text || "Please look at the attached file(s).");
    input.value = "";
    grow();
    syncSendButton();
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

  // Drag & drop anywhere in the panel, not just over the input box: dropping a file on the
  // transcript, a card or the header is the same gesture and must land in the same place.
  const panel = document.querySelector("main") || document.body;
  const overlay = $("#panelDrop");
  let depth = 0;
  const show = (on: boolean) => { if (overlay) overlay.hidden = !on; document.body.classList.toggle("dropping", on); };
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types || []).some((t) => t === "Files" || t === "text/uri-list");
  panel.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; show(true); });
  panel.addEventListener("dragover", (e) => { if (!hasFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; });
  panel.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth = Math.max(0, depth - 1); if (!depth) show(false); });
  panel.addEventListener("dragend", () => { depth = 0; show(false); });
  panel.addEventListener("drop", (e) => {
    e.preventDefault(); depth = 0; show(false);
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

// ── Voice input ──────────────────────────────────────────────────────────────────────────────────
// Tap the mic to speak, tap again to finish (Esc cancels). The gateway records and transcribes
// offline; the text is put into the box at the cursor for you to check before sending.
type VoiceState = "idle" | "starting" | "recording" | "transcribing";
let voiceState: VoiceState = "idle";
let voiceInput: HTMLTextAreaElement | null = null;
let voiceGrow: () => void = () => {};
let voiceBar: HTMLElement | null = null;
let voiceTimer: ReturnType<typeof setInterval> | undefined;
let voiceStarted = 0;
let voiceMax = 300;
let voiceCaret: { start: number; end: number } | null = null;

function initVoice(input: HTMLTextAreaElement, grow: () => void) {
  voiceInput = input; voiceGrow = grow;
  const mic = $("#micBtn");
  mic.addEventListener("click", () => {
    if (voiceState === "idle") {
      if (input.disabled) { toast("Choose an option on the plan first"); return; }
      voiceCaret = { start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length };
      send({ type: "voice", action: "start" });
      setVoice("starting");
    } else if (voiceState === "recording") {
      send({ type: "voice", action: "stop" });
      setVoice("transcribing");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (voiceState === "recording" || voiceState === "starting")) {
      e.preventDefault();
      send({ type: "voice", action: "cancel" });
      setVoice("idle");
      toast("Recording cancelled");
    }
  });
}

function fmt(sec: number) { return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`; }

function setVoice(next: VoiceState) {
  voiceState = next;
  const mic = document.getElementById("micBtn");
  mic?.classList.toggle("recording", next === "recording" || next === "starting");
  mic?.classList.toggle("transcribing", next === "transcribing");
  mic?.setAttribute("aria-label", next === "recording" ? "Finish recording" : next === "transcribing" ? "Transcribing" : "Voice input");
  mic?.setAttribute("title", next === "recording" ? "Tap to finish · Esc to cancel" : next === "transcribing" ? "Turning your speech into text…" : "Voice input: tap to speak, tap again to finish (offline, English)");
  clearInterval(voiceTimer);
  if (next === "idle") { voiceBar?.remove(); voiceBar = null; return; }
  const composer = voiceInput?.closest<HTMLElement>(".composer");
  if (!voiceBar && composer) { voiceBar = el("div", "voice-bar"); composer.prepend(voiceBar); }
  if (!voiceBar) return;
  if (next === "starting") voiceBar.innerHTML = `<span class="voice-dot"></span><span>Starting the microphone…</span><span class="voice-hint">Esc to cancel</span>`;
  if (next === "transcribing") voiceBar.innerHTML = `<span class="voice-wave"></span><span>Turning speech into text…</span>`;
  if (next === "recording") {
    const paint = () => {
      const sec = Math.floor((Date.now() - voiceStarted) / 1000);
      if (voiceBar) voiceBar.innerHTML = `<span class="voice-dot live"></span><span>Listening… ${fmt(sec)}</span><span class="voice-hint">tap ■ to finish · Esc to cancel</span>`;
      // Safety net: the gateway stops at the limit anyway; finish here so the text still arrives.
      if (sec >= voiceMax && voiceState === "recording") { send({ type: "voice", action: "stop" }); setVoice("transcribing"); }
    };
    paint();
    voiceTimer = setInterval(paint, 500);
  }
}

/** Host → webview: recording state, and the recognised text when finished. */
let toldBasicVoice = false;
export function onVoiceState(msg: { state: VoiceState; text?: string; note?: string; error?: string; maxSeconds?: number; engine?: "parakeet" | "windows" }) {
  if (msg.state === "recording") { voiceStarted = Date.now(); voiceMax = msg.maxSeconds || 300; }
  setVoice(msg.state);
  if (msg.state !== "idle") return;
  if (msg.error) { toast(msg.error.length > 160 ? `${msg.error.slice(0, 157)}…` : msg.error); return; }
  const text = (msg.text || "").trim();
  if (!text) { if (msg.note) toast(msg.note); return; }
  if (msg.engine === "windows" && !toldBasicVoice) {
    toldBasicVoice = true;
    toast("Used Windows speech (basic). Download Parakeet in the gateway dashboard for much better accuracy.");
  }
  const input = voiceInput;
  if (!input) return;
  const at = voiceCaret && voiceCaret.end <= input.value.length ? voiceCaret : { start: input.value.length, end: input.value.length };
  const before = input.value.slice(0, at.start);
  const after = input.value.slice(at.end);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const tail = after && !/^\s/.test(after) ? " " : "";
  input.value = `${before}${lead}${text}${tail}${after}`;
  const caret = (before + lead + text).length;
  voiceGrow();
  input.focus();
  input.setSelectionRange(caret, caret);
  voiceCaret = null;
}

/** The image types Kairo can actually read (magic bytes are checked again in the extension). */
const IMAGE_OK = /^image\/(png|jpe?g|webp|gif)$/i;
const MAX_IMAGE_ATTACH = 5 * 1024 * 1024;
const MAX_TEXT_ATTACH = 2 * 1024 * 1024;

function readInBrowser(f: File) {
  const looksImage = /^image\//i.test(f.type);
  if (looksImage && !IMAGE_OK.test(f.type)) {
    toast(`${f.name}: Kairo takes PNG, JPEG, WebP or GIF images — this one is ${f.type}. Save it as PNG and try again.`);
    return;
  }
  const limit = looksImage ? MAX_IMAGE_ATTACH : MAX_TEXT_ATTACH;
  if (f.size > limit) { toast(`${f.name} is too large to attach (max ${looksImage ? "5MB for an image" : "2MB for text"})`); return; }
  const reader = new FileReader();
  reader.onload = () => addAttachment({ name: f.name, content: String(reader.result || ""), kind: looksImage ? "image" : "text" });
  if (looksImage) reader.readAsDataURL(f); else reader.readAsText(f);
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
  syncSendButton();
}
