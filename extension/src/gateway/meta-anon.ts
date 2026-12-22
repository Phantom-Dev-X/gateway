/**
 * Meta AI (anonymous) transport — no Chrome, no account, no cookie.
 *
 * Talks meta.ai's private DGW WebSocket through the vendored `metaai-reversed` client.
 *
 * A meta.ai tab keeps its conversation for as long as the tab lives, and so does this: the
 * socket's conversation id is remembered per Kairo chat and passed back, so Meta's server
 * remembers every earlier turn (measured: a code planted in turn 1 was recalled by a turn 2
 * that carried only the question, while a fresh conversation had no idea). That means the
 * DeepSeek rule applies here too — send only what is new — and Kairo's messages stay the
 * durable memory because the server-side conversation dies with the process, exactly like a
 * tab refresh.
 *
 * Two things this module owns that no other provider needs:
 *
 *  1. WebSocket. VS Code's extension host targets node18, which has no global `WebSocket`
 *     (it arrived in node 22), so `ws` is installed and exposed once.
 *  2. JSON repair. Meta regularly emits invalid escapes inside long file content — a real
 *     reply asked for 1500 lines came back as valid-looking JSON that died on `\$` at
 *     character 48,849. Strict JSON.parse rejects the whole turn; the repair below strips
 *     backslashes that precede a character JSON does not allow, leaving everything else
 *     untouched.
 */
import { createRequire } from "module";

const requireCjs = createRequire(__filename);

/**
 * Instant or Thinking, per chat — the composer's mode picker on meta.ai, as a toggle.
 *
 * Thinking is the default: it is the same model either way, but it reasons first and returns its
 * working, which is what Kairo shows in the reasoning pane. Instant stays available for chat that
 * does not need it, and it is roughly 3-4x faster on small turns.
 */
export type MetaMode = "instant" | "thinking";
const metaModes = new Map<string, MetaMode>();

export function setMetaMode(chatId: string, mode: MetaMode): void {
  metaModes.set(chatId || "default", mode === "instant" ? "instant" : "thinking");
}
export function metaModeFor(chatId: string): MetaMode {
  return metaModes.get(chatId || "default") || "thinking";
}
/** The UI's "Thinking" toggle is a boolean; keep one translation in one place. */
export function setMetaThinking(chatId: string, on: boolean): void {
  setMetaMode(chatId, on ? "thinking" : "instant");
}
export function metaThinkingFor(chatId: string): boolean {
  return metaModeFor(chatId) === "thinking";
}

/** Meta AI's own reply cap is not a size limit but a correctness one: fix escapes, not length. */
const VALID_ESCAPE = /^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})$/;

/**
 * Make a Meta reply parseable.
 *
 * - drops ```json fences
 * - removes the backslash from escapes JSON does not define (`\$`, `\(`, `\.` …)
 * - escapes raw control characters that appear inside strings
 *
 * It never rewrites valid JSON, and it never guesses at missing content.
 */
export function repairJsonText(input: string): { text: string; repaired: number; fenced: boolean } {
  let text = String(input ?? "").trim();
  const fence = /^```[\w-]*\r?\n([\s\S]*?)\r?\n?```$/.exec(text);
  const fenced = !!fence;
  if (fence) text = fence[1].trim();

  let repaired = 0;
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') { inString = false; out += ch; continue; }
    if (ch === "\\") {
      const esc = text.slice(i + 1, i + 2);
      // \u takes four more characters; every other escape is a single character.
      const candidate = esc === "u" ? text.slice(i + 1, i + 6) : esc;
      // "\\" / "\"" / "\n" … are legal; "\$" is not, so it keeps its character and loses
      // the backslash. A truncated \u (end of reply) is treated the same way.
      if (!candidate || !VALID_ESCAPE.test(candidate)) {
        repaired++;
        continue;
      }
      out += ch + candidate;
      i += candidate.length;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20) { // a raw newline/tab inside a string is illegal JSON
      out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${code.toString(16).padStart(4, "0")}`;
      repaired++;
      continue;
    }
    out += ch;
  }
  return { text: out, repaired, fenced };
}

/** Trim to the outermost JSON object if the model wrapped it in prose. */
function sliceObject(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? text.slice(start, end + 1) : null;
}

export interface MetaAnonReply {
  text: string;
  /** How many invalid escapes had to be repaired (0 = the reply was already legal JSON). */
  repaired: number;
  /** The server-side conversation this turn belongs to; pass it back to continue that chat. */
  conversationId: string | null;
}

/** An image the user attached, on its way to a model that can look at it. */
export interface MetaFileInput {
  bytes: Buffer;
  name: string;
  mime: string;
}

export interface MetaAnonClient {
  ask(prompt: string, opts?: {
    signal?: AbortSignal;
    conversationId?: string | null;
    /** Live reasoning text, when the transport has a thinking stream (logged-in Thinking mode). */
    onReasoning?: (text: string) => void;
    /** Instant or Thinking for this turn. */
    mode?: MetaMode;
    /** Images for THIS turn, uploaded with it (Meta looks at them, nothing is described first). */
    files?: MetaFileInput[];
  }): Promise<MetaAnonReply>;
  reset(): void;
  close(): void;
}

type ChatCtor = new () => {
  complete(prompt: string): Promise<string>;
  resetSession?: () => void;
  close?: () => void;
};

/** Load the vendored client and make sure a WebSocket implementation exists. */
function loadClient(): { AnonChat: ChatCtor } {
  const g = globalThis as any;
  if (typeof g.WebSocket !== "function") {
    // node18 (VS Code's host) has none; ws is API-compatible for this use. These requires are
    // static on purpose so esbuild inlines both into out/extension.js — a dynamic require would
    // work in the repo and fail inside the packaged VSIX.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    g.WebSocket = require("ws");
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const lib = require("../vendor/metaai-reversed/index.js");
  if (!lib || typeof lib.AnonChat !== "function") throw new Error("The vendored metaai-reversed client is missing AnonChat.");
  return lib as { AnonChat: ChatCtor };
}

/** Where anonymous-transport failures are recorded (the Meta diagnostic log). */
let anonLogger: ((event: string, fields: { ok?: boolean; stage?: string; code?: string; detail?: string; httpStatus?: number }) => void) | null = null;
export function setAnonLogger(fn: typeof anonLogger): void { anonLogger = fn; }

/** Classify a raw anonymous failure without naming anything the user cannot act on. */
export function anonFailureKind(raw: string): string {
  if (/not available in your region|ABRAApiException/i.test(raw)) return "region_block";
  // Word boundaries matter here: a bare /age/ matched "language server" and reported a security block
  // as a birthday gate. Only name the age gate when Meta talks about age or a birthday.
  if (/\b(birthday|birthdate|age gate|age verification|your age)\b/i.test(raw)) return "age_gate";
  // Meta's abuse filter: its own words, and a different answer from "forbidden" (the fix is not a retry).
  if (/blocked by our security system|security system/i.test(raw)) return "security_block";
  if (/\b403\b/.test(raw)) return "forbidden";
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|socket hang up/i.test(raw)) return "network";
  if (/429|rate/i.test(raw)) return "rate";
  return "other";
}

/**
 * One anonymous round-trip, on demand: the command behind "Kairo: Test anonymous Meta AI".
 *
 * It creates a temporary visitor and asks for one word, so the answer is about the TRANSPORT, not
 * about a task: if this fails, nothing Kairo does with anonymous Meta AI can work, and the reason
 * is whatever this returns.
 */
/** Write one line to the Meta diagnostics log, if anything is listening (Kairo wires this up). */
export function anonLog(event: string, fields: { ok?: boolean; code?: string; stage?: string; detail?: string; httpStatus?: number }): void {
  try { anonLogger?.(event, fields); } catch { /* a log line must never break a turn */ }
}

/**
 * `chars` pads the prompt so the probe can ask a second question the transport alone cannot answer:
 * does meta.ai refuse anonymous requests because of the *network*, or because of the *size* of what
 * Kairo sends? The word "OK" getting through proves nothing about a 40 000-character agent prompt.
 */
export async function probeAnon(timeoutMs = 60_000, opts: { chars?: number } = {}): Promise<{ ok: boolean; detail: string; kind: string; chars: number }> {
  const client = new AnonMetaChat();
  const chars = Math.max(0, Math.floor(opts.chars || 0));
  const ask = chars > 0
    // Real prose, not one repeated symbol: a run of the same character is a different (and easier) filter test.
    // Built by repeating a real-looking sentence, then cut to EXACTLY the requested size — an earlier
    // version promised 40 000 characters and sent 20 188 because the sentence was shorter than assumed.
    ? "Reply with exactly: OK\n\nFor context, here is a sample of the sort of text my agent sends:\n" +
      `Note: read the file, keep the layout, and write the result back. The point is that a real turn is long and ordinary text. `.repeat(Math.ceil(chars / 108) + 1).slice(0, chars)
    : "Reply with exactly: OK";
  const signal = (() => { const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs); (t as any)?.unref?.(); return { signal: c.signal, done: () => clearTimeout(t) }; })();
  const started = Date.now();
  try {
    const reply = await client.ask(ask, { signal: signal.signal, mode: "instant" });
    const detail = `round-trip in ${Date.now() - started} ms · prompt ${ask.length} chars · reply ${JSON.stringify(String(reply.text || "").slice(0, 80))}`;
    anonLog("anon_probe", { ok: true, stage: "complete", detail, code: chars > 0 ? "large" : "small" });
    return { ok: true, detail, kind: "ok", chars: ask.length };
  } catch (err: any) {
    const raw = String(err?.message || err || "").slice(0, 400);
    const kind = anonFailureKind(raw);
    const detail = `${explainAnonError(err)} (after ${Date.now() - started} ms, prompt ${ask.length} chars)`;
    anonLog("anon_probe", { ok: false, stage: "createTempUser/complete", code: kind, detail: `prompt ${ask.length} chars · ${raw}` });
    return { ok: false, detail, kind, chars: ask.length };
  } finally {
    signal.done();
    try { client.close?.(); } catch { /* */ }
  }
}

/**
 * Send a real-size prompt the way Kairo now sends it — as several messages under the guest ceiling —
 * and report what came back. This is the test for "does the long turn work when it is not one blast".
 */
export async function probeAnonChunked(prompt: string, timeoutMs = 240_000): Promise<{ ok: boolean; kind: string; detail: string; pieces: number }> {
  const pieces = splitForChunks(prompt);
  const client = new AnonMetaChat();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  (timer as any)?.unref?.();
  const started = Date.now();
  try {
    const reply = await client.ask(prompt, { signal: ctl.signal, mode: "instant" });
    const text = String(reply.text || "");
    const looksJson = /\{/.test(text) && /"status"|"answer"|"actions"/.test(text);
    const detail = `${pieces.length} message(s), at most ${anonChunkChars} chars each, answered in ${Date.now() - started} ms · ` +
      `${looksJson ? "reply looks like Kairo's JSON" : "reply is not JSON"}: ${JSON.stringify(text.replace(/\s+/g, " ").slice(0, 140))}`;
    anonLog("anon_chunked_probe", { ok: true, code: looksJson ? "ok_json" : "ok_not_json", detail });
    return { ok: true, kind: looksJson ? "ok_json" : "ok_not_json", detail, pieces: pieces.length };
  } catch (err: any) {
    if (ctl.signal.aborted) return { ok: false, kind: "timeout", detail: `${pieces.length} message(s), no answer within ${Math.round(timeoutMs / 1000)} s`, pieces: pieces.length };
    const raw = String(err?.message || err || "").replace(/\s+/g, " ").trim();
    const kind = anonFailureKind(raw);
    anonLog("anon_chunked_probe", { ok: false, code: kind, detail: raw.slice(0, 380) });
    return { ok: false, kind, detail: raw.slice(0, 380), pieces: pieces.length };
  } finally {
    clearTimeout(timer);
    try { client.close?.(); } catch { /* */ }
  }
}

/**
 * Turn a raw anonymous-transport failure into something the user can act on.
 *
 * The one that matters most: meta.ai answers `createTempUser` with 403 "This service is not
 * available in your region." for blocked network locations, and the vendored client reduces that
 * to `UNKNOWN_ERROR`. Nothing Kairo can retry fixes a geo-block, so say what it is instead of
 * failing three times with a shrug.
 */
export function explainAnonError(err: unknown, promptChars = 0): string {
  const raw = String((err as any)?.message || err || "").replace(/\s+/g, " ").trim();
  if (!/not available in your region|ABRAApiException/i.test(raw) && /security system|refus|unknown|abuse|spam/i.test(raw) && promptChars > 8_000) {
    // Same service, much less trust: a guest has no account to lose, so a long automated-looking
    // message is exactly what meta.ai's filter is built to stop.
    return `meta.ai refused the message before the model saw it (it said: “${raw.slice(0, 200)}”). ` +
      `This turn was ${promptChars.toLocaleString("en-US")} characters long — a guest account gets far less leeway than a signed-in one, ` +
      "and a long agent prompt looks like automated traffic to Meta's filter. Meta AI (logged in) does not hit this as often. " +
      "Meta AI (anonymous) is best used for short sends.";
  }
  if (/not available in your region|ABRAApiException|\b403\b/i.test(raw)) {
    return "Meta AI refused the anonymous request from this network: “This service is not available in your region.” " +
      "That is Meta's own geo-block, not a Kairo fault. Anonymous Meta AI goes straight from VS Code to meta.ai, so a " +
      "browser VPN extension cannot change it — only the network the computer itself uses can (a system-wide VPN, or a " +
      "different connection). Logged-in Meta AI with your own browser cookies is not blocked this way: use Meta AI " +
      "(logged in) instead, or switch the VPN to a region where meta.ai is available.";
  }
  if (/ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(raw)) {
    return `Meta AI could not be reached from this network (${raw.slice(0, 160)}). Check the connection, or use Meta AI (logged in) through a Chrome profile.`;
  }
  return raw || "Meta AI (anonymous) failed without saying why.";
}

/**
 * How much text one anonymous message may carry.
 *
 * Measured on a real machine: a 17 781-character slice of Kairo's prompt was refused while its 17 782-
 * character sibling, sent seconds later on the same channel, was accepted — and 8 890-character slices
 * always passed. That is a guest size limit with a fuzzy edge, not a banned word, so long turns are cut
 * into pieces comfortably under it instead of being sent once and refused.
 */
let anonChunkChars = 8_000;
export function setAnonChunkChars(n: number): void { anonChunkChars = Math.max(1_000, Math.min(60_000, Math.floor(n) || 8_000)); }
export function anonChunkLimit(): number { return anonChunkChars; }

/**
 * Cut a prompt into pieces no longer than `limit`, at line breaks where possible, so a tool schema or a
 * paragraph is not split mid-word. Nothing is dropped and the order is kept.
 */
export function splitForChunks(text: string, limit = anonChunkChars): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const at = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(". "));
    const cut = at > limit * 0.6 ? at + 1 : limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length) out.push(rest);
  return out;
}

/** The prompt of the most recent anonymous send, in memory only, for bisecting a refusal. */
let lastPromptText = "";
export function lastAnonPrompt(): string { return lastPromptText; }

/**
 * One raw send with a fresh guest and no retry: the unit the bisect loop needs. `probeAnon` asks a
 * question of its own; this sends whatever text it is given, so pieces of a real prompt can be tested.
 */
export async function sendAnonRaw(text: string, timeoutMs = 90_000): Promise<{ ok: boolean; kind: string; detail: string }> {
  const client = new AnonMetaChat();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  (timer as any)?.unref?.();
  try {
    const reply = await client.ask(text, { signal: ctl.signal, mode: "instant" });
    return { ok: true, kind: "ok", detail: String(reply.text || "").replace(/\s+/g, " ").slice(0, 100) };
  } catch (err: any) {
    if (ctl.signal.aborted) return { ok: false, kind: "timeout", detail: `no answer within ${Math.round(timeoutMs / 1000)} s` };
    const raw = String(err?.message || err || "").replace(/\s+/g, " ").trim();
    return { ok: false, kind: anonFailureKind(raw), detail: raw.slice(0, 200) };
  } finally {
    clearTimeout(timer);
    try { client.close?.(); } catch { /* */ }
  }
}

/**
 * Find out WHICH part of a refused prompt meta.ai will not take.
 *
 * The guess "it is too long" is only worth acting on if the halves of the same prompt pass: if they
 * do, the trigger is size; if one half still fails, the trigger is the words in that half, and the
 * smallest failing slice is the thing to look at. A quarter of a prompt is useless to read, so the
 * descent stops there and reports the smallest refusal it found.
 */
export async function bisectAnonPrompt(
  text: string,
  opts: {
    send?: (t: string) => Promise<{ ok: boolean; kind: string; detail: string }>;
    /** A known-good one-liner. When it fails, the channel is blocked and no text can be blamed. */
    control?: () => Promise<{ ok: boolean; kind: string; detail: string }>;
    maxSends?: number;
    floor?: number;
    /** Breathing room between sends, so the test does not create the burst it is trying to rule out. */
    pauseMs?: number;
  } = {},
): Promise<{ sends: Array<{ chars: number; ok: boolean; kind: string; from: number; to: number; head: string; control?: boolean }>; verdict: string }> {
  const send = opts.send || ((t: string) => sendAnonRaw(t));
  const floor = opts.floor ?? 1200;
  const pauseMs = opts.pauseMs ?? 0;
  let budget = opts.maxSends ?? 9;
  type Piece = { text: string; start: number };
  const sends: Array<{ chars: number; ok: boolean; kind: string; from: number; to: number; head: string; control?: boolean }> = [];
  const readable = (t: string) => t.replace(/(.)\1{7,}/g, (m, ch) => `${ch}×${m.length}`).replace(/\s+/g, " ").trim().slice(0, 160);
  const wait = () => (pauseMs > 0 ? new Promise((r) => setTimeout(r, pauseMs)) : Promise.resolve());
  const attempt = async (piece: Piece) => {
    budget--;
    const r = await send(piece.text);
    sends.push({ chars: piece.text.length, ok: r.ok, kind: r.kind, from: piece.start, to: piece.start + piece.text.length - 1, head: readable(piece.text) });
    return r;
  };
  // A control send proves the channel still works. Without it, "everything failed" is unreadable: it may
  // be the text, or it may be that meta.ai stopped taking anonymous sends from this machine minutes ago.
  const probe = async (label: string, at: number) => {
    if (!opts.control) return null;
    await wait();
    const r = await opts.control();
    sends.push({ chars: 22, ok: r.ok, kind: r.kind, from: at, to: at, head: label, control: true });
    return r;
  };
  const opened = await probe("control · plain “OK” before the test", 0);
  if (opened && !opened.ok) {
    return {
      sends,
      verdict: `The channel is blocked right now, so this run cannot name any text: even a one-line “OK” came back ${opened.kind}. ` +
        "meta.ai is refusing anonymous sends from this machine at the moment — usually after a burst of attempts. " +
        "Wait 10–15 minutes, then run this again (or use “Meta AI (your login)” meanwhile).",
    };
  }
  const whole = await attempt({ text, start: 0 });
  if (whole.ok) {
    return { sends, verdict: `The whole prompt (${text.length} characters) went through this time — the refusal is intermittent, not about this text.` };
  }
  const failures: Piece[] = [];
  const queue: Piece[] = [{ text, start: 0 }];
  let blocked: string | null = null;
  let sinceControl = 0;
  while (budget > 0 && queue.length) {
    const piece = queue.shift()!;
    if (piece.text.length <= floor) continue;
    const mid = Math.floor(piece.text.length / 2);
    for (const half of [{ text: piece.text.slice(0, mid), start: piece.start }, { text: piece.text.slice(mid), start: piece.start + mid }]) {
      if (budget <= 0) break;
      await wait();
      const r = await attempt(half);
      if (!r.ok) { failures.push(half); queue.push(half); }
      // Check the channel every third content send: a control that fails means the rest would be noise.
      if (++sinceControl >= 3 && (queue.length || budget > 0)) {
        sinceControl = 0;
        const c = await probe(`control · plain “OK” mid-test`, half.start);
        if (c && !c.ok) { blocked = c.kind; break; }
      }
    }
    if (blocked) break;
  }
  if (blocked) {
    return {
      sends,
      verdict: `The channel stopped accepting sends partway through (a plain “OK” came back ${blocked} after the large ones). ` +
        "That points at the burst rather than at any one piece, and it also explains the original refusal if you had tried a few times before it. " +
        "Wait 10–15 minutes, keep the pacing, and run this again.",
    };
  }
  const contentSends = sends.filter((x) => !x.control);
  const passedAny = contentSends.some((x) => x.ok);
  if (!failures.length) {
    return {
      sends,
      verdict: passedAny
        ? `Every piece of the prompt that was tested went through on its own, but the whole ${text.length} characters did not: the trigger is the total size, not any one part.`
        : `Nothing passed, not even the control — treat this run as a blocked channel and try again later.`,
    };
  }
  const smallest = failures.reduce((a, b) => (b.text.length < a.text.length ? b : a));
  const range = `characters ${smallest.start.toLocaleString("en-US")}–${(smallest.start + smallest.text.length - 1).toLocaleString("en-US")} of the original`;
  if (!passedAny) {
    // Nothing passed on its own, so the honest reading is "all of it is refused", not "this piece is special".
    return {
      sends,
      verdict: `Every piece was refused, including one that is just Kairo's instructions with no tools and no workspace text (${range}). ` +
        "With a working control send in between, that means the refusal is about this prompt's content — not its size, and not Kairo's plumbing. " +
        "It is the same text that the plain-prose probe never contained: the assistant contract and the tool descriptions.",
    };
  }
  const narrowed = smallest.text.length <= floor ? "" : " (the send budget ran out before it could be split further)";
  return {
    sends,
    verdict: `meta.ai refuses this ${smallest.text.length}-character piece on its own${narrowed} (${range}) while another piece passed: the trigger is that text, not the size. It starts: “${readable(smallest.text)}…”`,
  };
}

/**
 * One client per Kairo chat, created on demand. Instances are cheap and hold no credentials;
 * `close()` is best-effort because the socket may already be gone.
 */
export class AnonMetaChat implements MetaAnonClient {
  private chat: any = null;
  /** The last reply exactly as Meta sent it, for diagnostics (never sent anywhere). */
  lastRaw = "";

  constructor(private readonly factory: () => { AnonChat: ChatCtor } = loadClient) {}

  private instance(): any {
    if (!this.chat) this.chat = new (this.factory().AnonChat)();
    return this.chat;
  }

  async ask(prompt: string, opts: { signal?: AbortSignal; conversationId?: string | null; onReasoning?: (text: string) => void; mode?: MetaMode; files?: MetaFileInput[] } = {}): Promise<MetaAnonReply> {
    if (opts.signal?.aborted) {
      const e: any = new Error("The request was stopped.");
      e.name = "AbortError";
      throw e;
    }
    const chat = this.instance();
    const options: any = {};
    if (opts.conversationId) options.conversationId = opts.conversationId;
    if (opts.mode) options.mode = opts.mode;
    if (opts.files && opts.files.length) options.files = opts.files;
    if (opts.onReasoning) {
      // Anonymous Thinking mode does return its reasoning; pass it through when the UI wants it.
      options.onThinking = ({ text }: { text: string }) => { try { opts.onReasoning!(text); } catch { /* UI */ } };
    }
    // Kept in memory only, and only so a refusal can be bisected against the exact text that was
    // refused. It is never written to the diagnostic log or sent anywhere but meta.ai.
    lastPromptText = prompt.slice(0, 400_000);
    // A guest message has a soft ceiling around 10-16 k characters, so a long prompt is sent as several
    // messages in the SAME conversation: the model still sees one request, Meta never sees one huge send.
    const pieces = splitForChunks(prompt);
    if (pieces.length > 1) {
      anonLog("anon_chunked", { ok: true, stage: "ask", code: `pieces_${pieces.length}`, detail: `${prompt.length} chars in ${pieces.length} messages of at most ${anonChunkChars}` });
      let rawLast: any;
      let cid: string | null | undefined = options.conversationId;
      for (let i = 0; i < pieces.length; i++) {
        const isLast = i === pieces.length - 1;
        const head = isLast
          ? `(Part ${i + 1} of ${pieces.length}. That is the end of the message: answer the request now, in the required JSON format only.)\n`
          : `(Part ${i + 1} of ${pieces.length} of one message. Do not answer yet — the rest follows.)\n`;
        const tail = isLast ? "" : "";
        const step: any = { ...options, ...(cid ? { conversationId: cid } : {}), ...(i === 0 && options.files ? { files: options.files } : { files: undefined }) };
        try {
          rawLast = await chat.complete(head + pieces[i] + tail, step);
        } catch (err: any) {
          if (opts.signal?.aborted) throw err;
          const rawErr = String(err?.message || err || "").slice(0, 400);
          anonLog("anon_failed", { ok: false, stage: `chunk_${i + 1}_of_${pieces.length}`, code: anonFailureKind(rawErr), detail: `${pieces[i].length} chars · ${rawErr}` });
          throw new Error(explainAnonError(err, pieces[i].length));
        }
        cid = chat._lastResponse?.conversationId || cid;
      }
      const text0 = typeof rawLast === "string" ? rawLast : JSON.stringify(rawLast);
      this.lastRaw = text0;
      const fixed0 = repairJsonText(text0);
      return { text: fixed0.text, repaired: fixed0.repaired, conversationId: chat._lastResponse?.conversationId || null };
    }
    let raw: any;
    const size = `${prompt.length} chars · ${opts.files?.length || 0} file(s) · ${opts.conversationId ? "reply" : "first"} message · ${opts.mode || "default"}`;
    try {
      raw = await chat.complete(prompt, options);
    } catch (err: any) {
      if (opts.signal?.aborted) throw err;
      const raw = String(err?.message || err || "").slice(0, 400);
      // The size belongs in the line: it is the one thing that differs between the probe ("OK") and a real turn.
      anonLog("anon_failed", { ok: false, stage: "ask", code: anonFailureKind(raw), detail: `${size} · ${raw}` });
      throw new Error(explainAnonError(err, prompt.length));
    }
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    this.lastRaw = text;
    const fixed = repairJsonText(text);
    return { text: fixed.text, repaired: fixed.repaired, conversationId: chat._lastResponse?.conversationId || null };
  }

  /** Start a brand-new conversation with Meta (drops its socket-side context). */
  reset(): void {
    try { this.chat?.resetSession?.(); } catch { /* already gone */ }
  }

  close(): void {
    try { this.chat?.close?.(); } catch { /* already gone */ }
    this.chat = null;
  }
}

/** Convenience for callers that just want one parsed object out of a raw reply. */
/** Where a JSON string's frame stands at the end of the text — the only honest cut detector. */
export interface JsonEndState {
  /** The text stops inside a string literal: the file body itself is incomplete. */
  inString: boolean;
  /** Brackets/braces still open at the end. */
  open: string[];
  /** A closer arrived that does not match the opener: corruption, not truncation. */
  broken: boolean;
}

function scanJson(text: string): JsonEndState {
  const open: string[] = [];
  let inString = false;
  let escaped = false;
  let broken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{" || ch === "[") { open.push(ch); continue; }
    if (ch === "}" || ch === "]") {
      logged: {
        if (open[open.length - 1] !== (ch === "}" ? "{" : "[")) { broken = true; break logged; }
        open.pop();
      }
    }
  }
  return { inString, open, broken };
}

/** True when the reply simply stopped early (as opposed to being malformed). */
export function isCutOffJson(text: string): boolean {
  const st = scanJson(text.replace(/\s+$/, ""));
  return !st.broken && (st.inString || st.open.length > 0);
}

/**
 * Meta sometimes ends a turn one framing step early: the text of the file is complete, but the
 * closing `]}` of the envelope never arrives (measured on a 6,658-char reply that stopped at
 * `</html>\n"}}`). Restoring only the *structural* tail is safe — it adds no content. A reply cut
 * off inside a string is a different animal (a half-written file), so this refuses that case and
 * lets the provider treat it as a failure rather than writing a truncated file to disk.
 */
export function closeTruncatedJson(text: string): { text: string; added: string } | null {
  const body = text.replace(/\s+$/, "");
  if (!body) return null;
  const st = scanJson(body);
  if (st.inString || st.broken || !st.open.length) return null;
  const added = st.open.reverse().map(o => (o === "{" ? "}" : "]")).join("");
  return { text: body + added, added };
}

export function parseRepairedJson(raw: string): { obj: any | null; repaired: number; fenced: boolean } {
  const fixed = repairJsonText(raw);
  const candidates = [fixed.text];
  const sliced = sliceObject(fixed.text);
  if (sliced && sliced !== fixed.text) candidates.push(sliced);
  for (const c of candidates) {
    try { return { obj: JSON.parse(c), repaired: fixed.repaired, fenced: fixed.fenced }; }
    catch { /* next */ }
  }
  return { obj: null, repaired: fixed.repaired, fenced: fixed.fenced };
}
