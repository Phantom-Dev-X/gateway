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
  summary: string;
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

/** Prefix of the note Kairo adds when a reply only announced work; it is not a user request. */
export const AUTO_CONTINUE_PREFIX = "[Kairo auto-continue]";

/** Extractive summary (no model call): what was asked, what was touched, how it ended. */
export function summarizeTurns(messages: ChatMessage[]): { summary: string; files: string[]; tools: string[] } {
  const asks: string[] = []; const files = new Set<string>(); const tools = new Set<string>();
  let lastAnswer = "";
  for (const m of messages) {
    if (m.role === "user") {
      if (typeof m.content === "string" && m.content.startsWith(AUTO_CONTINUE_PREFIX)) continue;
      const t = msgText(m).replace(/<environment_details>[\s\S]*?<\/environment_details>/g, "").replace(/\[Image attachment[^\]]*\]/g, "[image]").replace(/\s+/g, " ").trim();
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
      try { const s = JSON.parse(line); if (s.del) this.drop(s.del); else this.add(s); } catch { /* torn line */ }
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

  forChat(chatId: string): ArchiveSegment[] { return this.segments.filter((s) => s.chatId === chatId); }
  get(id: string): ArchiveSegment | undefined { return this.byId.get(id); }
  /** Blob hashes still referenced (kept by blob garbage collection). */
  liveBlobs(): string[] { return this.segments.map((s) => s.blob); }

  async archive(chatId: string, messages: ChatMessage[], fromTurn: number, toTurn: number, range?: { fromMsg: number } | { removed: true }): Promise<ArchiveSegment> {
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
    };
    this.add(s);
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
  async recall(opts: { query?: string; id?: string; chatId?: string; maxChars?: number }): Promise<string> {
    const max = opts.maxChars ?? 12000;
    if (opts.id) {
      const msgs = await this.messages(opts.id);
      if (!msgs) return `No archived segment ${opts.id}.`;
      const s = this.byId.get(opts.id)!;
      const text = msgs.map((m) => `[${m.role}] ${msgText(m)}`).join("\n\n");
      return `Archived segment ${s.id} (turns ${s.fromTurn}–${s.toTurn}):\n${text.length > max ? text.slice(0, max) + "\n… [truncated — search for a narrower topic]" : text}`;
    }
    const q = String(opts.query || "").trim();
    if (!q) {
      const list = opts.chatId ? this.forChat(opts.chatId) : this.segments.slice(-10);
      return list.length ? list.map((s) => `${s.id} (turns ${s.fromTurn}–${s.toTurn}): ${s.summary}`).join("\n") : "Nothing is archived.";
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
      const block = `${s.id}${s.chatId === opts.chatId ? " (this chat)" : " (another chat)"} turns ${s.fromTurn}–${s.toTurn}: ${s.summary}\n${lines.join("\n")}`;
      out.push(block.slice(0, budget));
      budget -= block.length;
      if (budget <= 0) break;
    }
    return `${out.join("\n\n")}\n\nCall recall_history with an id for a segment's full text.`;
  }
}
