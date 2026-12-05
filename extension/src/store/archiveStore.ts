import * as fsp from "fs/promises";
import * as path from "path";
import { randomBytes } from "crypto";
import type { ChatMessage } from "../shared/protocol";
import { BlobStore } from "./blobStore";
import { SearchIndex, keyTerms, tokenize, splitCamel } from "./searchIndex";

/**
 * Archived conversation: when a chat grows past the context threshold, its oldest turns move here
 * (full text in the blob store, a short summary + search terms in an index). The model sees a
 * one-line-per-segment index in its prompt and fetches details with recall_history.
 */

export interface ArchiveSegment {
  id: string;
  chatId: string;
  createdAt: number;
  /** 1-based user-turn numbers covered. */
  fromTurn: number;
  toTurn: number;
  /** Absolute message range [fromMsg, toMsg) in the chat; absent for text removed by a rewind. */
  fromMsg?: number;
  toMsg?: number;
  /** Messages removed from the chat by a rewind (kept only for search). */
  removed?: boolean;
  messageCount: number;
  /** Extractive summary (no model call); used until/unless a model summary exists. */
  summary: string;
  /** Model-written summaries (gateway Groq models): detailed for the 4 newest archived requests, short for older ones. */
  detail?: string;
  short?: string;
  summarizedBy?: string;
  files: string[];
  tools: string[];
  terms: string[];
  blob: string;
  chars: number;
}

const msgText = (m: ChatMessage): string => {
  const c: any = (m as any).content;
  const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text || "").join(" ") : "";
  const calls = ((m as any).tool_calls || []).map((t: any) => `${t.function?.name}(${String(t.function?.arguments || "").slice(0, 400)})`).join(" ");
  return [text, calls].filter(Boolean).join(" ");
};

/**
 * The request as text. Word for word (`full`) for recall_history; for the summary model the long
 * parts (tool results, file contents in tool arguments) are shortened so the transcript stays small.
 */
export function transcriptText(messages: ChatMessage[], opts: { full?: boolean } = {}): string {
  const cap = (t: string, n: number) => (opts.full || t.length <= n ? t : `${t.slice(0, n)} … [${t.length - n} more characters]`);
  const out: string[] = [];
  for (const m of messages) {
    const c: any = (m as any).content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text || "").join(" ") : "";
    if (m.role === "tool") { out.push(`[tool result ${(m as any).tool_call_id || ""}] ${cap(text, 700)}`); continue; }
    const body = m.role === "assistant" ? text.replace(/<think>[\s\S]*?<\/think>/g, "").trim() : text;
    const calls = ((m as any).tool_calls || []).map((t: any) => `→ ${t.function?.name} ${cap(String(t.function?.arguments || ""), 400)} (id ${t.id})`);
    const line = [body ? cap(body, m.role === "user" ? 5000 : 3500) : "", ...calls].filter(Boolean).join("\n");
    if (line) out.push(`[${m.role}] ${line}`);
  }
  return out.join("\n\n");
}

/** Prefix of the note Kairo adds when a reply only announced work; it is not a user request. */
export const AUTO_CONTINUE_PREFIX = "[Kairo auto-continue]";

/**
 * Notes Kairo itself adds as user messages (auto-continue, Continue/handover, mode switch, cut-off
 * continuation, self-check). They belong to the request they appear in; they never start one.
 */
export function isKairoNote(m: ChatMessage): boolean {
  const c: any = (m as any).content;
  return m.role === "user" && typeof c === "string" && (c.startsWith("[Kairo") || c.startsWith("[Automatic self-check"));
}

/** Extractive summary (no model call): what was asked, what was touched, how it ended. */
export function summarizeTurns(messages: ChatMessage[]): { summary: string; files: string[]; tools: string[] } {
  const asks: string[] = []; const files = new Set<string>(); const tools = new Set<string>();
  let lastAnswer = "";
  for (const m of messages) {
    if (m.role === "user") {
      if (isKairoNote(m)) continue;
      const t = msgText(m).replace(/\[Image attachment[^\]]*\]/g, "[image]").replace(/\s+/g, " ").trim();
      if (t) asks.push(t.slice(0, 140));
    } else if (m.role === "assistant") {
      for (const tc of (m as any).tool_calls || []) {
        const name = tc.function?.name; if (name) tools.add(name);
        try { const a = JSON.parse(tc.function?.arguments || "{}"); for (const k of ["path", "dir", "file_path"]) if (typeof a[k] === "string" && a[k].length < 200) files.add(a[k]); } catch { /* partial args */ }
      }
      const t = msgText(m).replace(/<think>[\s\S]*?<\/think>/g, "").replace(/\s+/g, " ").trim();
      if (t && !(m as any).tool_calls?.length) lastAnswer = t;
    }
  }
  const parts = [`Asked: ${asks.map((a) => `“${a}”`).join(" → ") || "(no user text)"}`];
  if (files.size) parts.push(`Files: ${[...files].slice(0, 12).join(", ")}`);
  if (lastAnswer) parts.push(`Outcome: ${lastAnswer.slice(0, 220)}`);
  return { summary: parts.join(" · "), files: [...files], tools: [...tools] };
}

/** Rough token estimate (≈4 chars per token), counting tool-call arguments too. */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) chars += msgText(m).length + 12;
  return Math.ceil(chars / 4);
}

export class ArchiveStore {
  private segments: ArchiveSegment[] = [];
  private byId = new Map<string, ArchiveSegment>();
  private index = new SearchIndex();
  private chain: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(dir: string, private readonly blobs: BlobStore) {
    this.file = path.join(dir, "archive.jsonl");
  }

  async init() {
    const text = await fsp.readFile(this.file, "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const s = JSON.parse(line);
        if (s.del) this.drop(s.del);
        else if (s.patch) this.applySummary(s.patch, s);
        else this.add(s);
      } catch { /* torn line */ }
    }
  }

  private add(s: ArchiveSegment) {
    this.segments.push(s);
    this.byId.set(s.id, s);
    this.index.add(s.id, [...s.terms, ...tokenize(splitCamel(s.summary))]);
  }

  private drop(id: string) {
    this.segments = this.segments.filter((s) => s.id !== id);
    this.byId.delete(id);
    this.index.remove(id);
  }

  private applySummary(id: string, sum: { detail?: string; short?: string; by?: string }) {
    const s = this.byId.get(id);
    if (!s || !sum.detail || !sum.short) return;
    s.detail = sum.detail; s.short = sum.short; if (sum.by) s.summarizedBy = sum.by;
    this.index.remove(id);
    this.index.add(id, [...s.terms, ...tokenize(splitCamel(`${s.summary} ${s.short} ${s.detail}`))]);
  }

  /** Attach a model-written summary to a segment (kept in the archive file). */
  async setSummary(id: string, sum: { detail: string; short: string; by?: string }) {
    if (!this.byId.has(id)) return;
    this.applySummary(id, sum);
    const line = JSON.stringify({ patch: id, detail: sum.detail, short: sum.short, by: sum.by }) + "\n";
    this.chain = this.chain.catch(() => {}).then(() => fsp.appendFile(this.file, line));
    await this.chain;
  }

  forChat(chatId: string): ArchiveSegment[] { return this.segments.filter((s) => s.chatId === chatId); }
  get(id: string): ArchiveSegment | undefined { return this.byId.get(id); }
  /** Blob hashes still referenced (kept by blob garbage collection). */
  liveBlobs(): string[] { return this.segments.map((s) => s.blob); }

  async archive(chatId: string, messages: ChatMessage[], fromTurn: number, toTurn: number, range?: { fromMsg: number } | { removed: true }, model?: { detail: string; short: string; by?: string } | null): Promise<ArchiveSegment> {
    const full = JSON.stringify(messages);
    const blob = await this.blobs.put(full);
    const { summary, files, tools } = summarizeTurns(messages);
    const s: ArchiveSegment = {
      id: `arc_${Date.now().toString(36)}${randomBytes(2).toString("hex")}`,
      chatId, createdAt: Date.now(), fromTurn, toTurn, messageCount: messages.length,
      summary: range && "removed" in range ? `(Removed from the chat by a rewind) ${summary}` : summary,
      files, tools, terms: keyTerms(messages.map(msgText).join("\n")), blob, chars: full.length,
      ...(range && "fromMsg" in range ? { fromMsg: range.fromMsg, toMsg: range.fromMsg + messages.length } : {}),
      ...(range && "removed" in range ? { removed: true } : {}),
      ...(model?.detail && model.short ? { detail: model.detail, short: model.short, ...(model.by ? { summarizedBy: model.by } : {}) } : {}),
    };
    this.add(s);
    if (s.detail) this.applySummary(s.id, { detail: s.detail, short: s.short, by: s.summarizedBy });
    const line = JSON.stringify(s) + "\n";
    this.chain = this.chain.catch(() => {}).then(() => fsp.appendFile(this.file, line));
    await this.chain;
    return s;
  }

  async messages(id: string): Promise<ChatMessage[] | null> {
    const s = this.byId.get(id);
    if (!s) return null;
    const buf = await this.blobs.get(s.blob);
    try { return buf ? JSON.parse(buf.toString("utf8")) : null; } catch { return null; }
  }

  /** Drop a chat's archive (when the chat is deleted), or only the given segments. */
  async deleteChat(chatId: string, only?: (s: ArchiveSegment) => boolean) {
    for (const s of this.forChat(chatId).filter((x) => !only || only(x))) {
      this.drop(s.id);
      const line = JSON.stringify({ del: s.id }) + "\n";
      this.chain = this.chain.catch(() => {}).then(() => fsp.appendFile(this.file, line));
    }
    await this.chain;
  }

  /**
   * Find archived parts: best segments for the query (this chat first), each with the matching
   * lines quoted. With `id`, returns that segment's full text (truncated to `maxChars`).
   */
  async recall(opts: { query?: string; id?: string; chatId?: string; maxChars?: number; part?: number }): Promise<string> {
    const max = opts.maxChars ?? 12000;
    if (opts.id) {
      const msgs = await this.messages(opts.id);
      if (!msgs) return `No archived segment ${opts.id}.`;
      const s = this.byId.get(opts.id)!;
      // Word for word, in parts of `max` characters (cut at a line break when possible).
      const text = transcriptText(msgs, { full: true });
      const parts: string[] = [];
      for (let i = 0; i < text.length;) {
        let end = Math.min(text.length, i + max);
        if (end < text.length) { const nl = text.lastIndexOf("\n", end); if (nl > i + max * 0.6) end = nl + 1; }
        parts.push(text.slice(i, end));
        i = end;
      }
      if (!parts.length) parts.push("");
      const n = Math.min(Math.max(1, Math.floor(Number(opts.part) || 1)), parts.length);
      const label = s.fromTurn === s.toTurn ? `request ${s.fromTurn}` : `requests ${s.fromTurn}–${s.toTurn}`;
      const more = parts.length > 1 ? ` — part ${n} of ${parts.length}${n < parts.length ? `; call recall_history with this id and part ${n + 1} for the next part` : ""}` : "";
      return `Archived ${label} (${s.id}), word for word${more}:\n${parts[n - 1]}`;
    }
    const q = String(opts.query || "").trim();
    if (!q) {
      const list = opts.chatId ? this.forChat(opts.chatId) : this.segments.slice(-10);
      return list.length ? list.map((s) => `${s.id} (turns ${s.fromTurn}–${s.toTurn}): ${s.short || s.summary}`).join("\n") : "Nothing is archived.";
    }
    const scoped = opts.chatId ? this.index.search(q, 3, (id) => this.byId.get(id)?.chatId === opts.chatId) : [];
    const global = this.index.search(q, 5).filter((h) => !scoped.some((s) => s.id === h.id));
    const hits = [...scoped, ...global].slice(0, 4);
    if (!hits.length) return `No archived conversation matches “${q}”.`;
    const terms = new Set(tokenize(splitCamel(q)));
    const out: string[] = [];
    let budget = max;
    for (const h of hits) {
      const s = this.byId.get(h.id)!;
      const msgs = (await this.messages(s.id)) || [];
      const lines: string[] = [];
      for (const m of msgs) {
        for (const line of msgText(m).split(/\n+/)) {
          const lt = tokenize(splitCamel(line));
          if (lt.some((t) => terms.has(t) || [...terms].some((q2) => q2.length >= 3 && t.startsWith(q2)))) lines.push(`  [${m.role}] ${line.trim().slice(0, 300)}`);
          if (lines.length >= 12) break;
        }
        if (lines.length >= 12) break;
      }
      const block = `${s.id}${s.chatId === opts.chatId ? " (this chat)" : " (another chat)"} turns ${s.fromTurn}–${s.toTurn}: ${s.short || s.summary}\n${lines.join("\n")}`;
      out.push(block.slice(0, budget));
      budget -= block.length;
      if (budget <= 0) break;
    }
    return `${out.join("\n\n")}\n\nCall recall_history with an id for a segment's full text.`;
  }
}
