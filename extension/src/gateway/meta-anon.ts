/**
 * Meta AI (anonymous) transport — no Chrome, no account, no cookie.
 *
 * Talks meta.ai's private DGW WebSocket through the vendored `metaai-reversed` client.
 * Kairo's own conversation is the memory: every turn is sent as a full prompt, exactly like
 * the DeepSeek path did before chats were reused, so no server-side session is required and
 * nothing is lost when the socket drops.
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
}

export interface MetaAnonClient {
  ask(prompt: string, opts?: { signal?: AbortSignal }): Promise<MetaAnonReply>;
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

  async ask(prompt: string, opts: { signal?: AbortSignal } = {}): Promise<MetaAnonReply> {
    if (opts.signal?.aborted) {
      const e: any = new Error("The request was stopped.");
      e.name = "AbortError";
      throw e;
    }
    const raw = await this.instance().complete(prompt);
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    this.lastRaw = text;
    const fixed = repairJsonText(text);
    return { text: fixed.text, repaired: fixed.repaired };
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
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{" || ch === "[") { stack.push(ch); continue; }
    if (ch === "}" || ch === "]") {
      const want = ch === "}" ? "{" : "[";
      // A mismatch means the envelope is malformed, not merely cut short: do not guess.
      if (stack[stack.length - 1] !== want) return null;
      stack.pop();
    }
  }
  // Cut off mid-string (would be a half-written file) or already balanced (nothing to restore).
  if (inString || !stack.length) return null;
  const added = stack.reverse().map(o => (o === "{" ? "}" : "]")).join("");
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
