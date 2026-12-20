import type { Memento } from "vscode";
import type { ChatMessage, ChatSummary, ToWebview, TurnReviewView, UiHistEntry } from "../shared/protocol";
import { randomUUID } from "crypto";
import type { TurnInfo, ChatUsage } from "./turns";

export interface SavedChat {
  id: string; title: string; updatedAt: number; entries: UiHistEntry[];
  messages: ChatMessage[]; imageRefs: [string, string][];
  /** Requests and their rewind points. */
  turns?: TurnInfo[];
  /** Messages moved to the archive (absolute positions start after them). */
  archivedCount?: number;
  /** Requests whose messages were archived. */
  archivedTurns?: number;
  usage?: ChatUsage;
  /** Independent after-turn reviews, saved separately from live transcript replay. */
  turnReviews?: TurnReviewView[];
  /** Summary of the previous task, added to the system prompt of this chat. */
  carryover?: string;
  /** When the user marked the task complete. */
  completedAt?: number;
  /** Preserve even an otherwise empty Kairo chat once a ChatGPT connection was attempted. */
  chatgptLinked?: boolean;
  /**
   * What a request did while this chat was not on screen: the live events since entry `from`.
   * Opening the chat plays them back, which draws and saves the transcript exactly as if it had
   * been watched (see host/chatRuns.ts).
   */
  pending?: { id: string; from: number; events: ToWebview[] };
}
export type { ChatSummary } from "../shared/protocol";

/** Kairo's storage key, and the key used by the previous extension (imported once on first run). */
export const CHATS_KEY = "kairo.sessions.v1";
export const LEGACY_CHATS_KEY = "studioIndexCoder.sessions.v1";

/** Workspace-local state, not project files or globally shared chat state. */
export class ChatStore {
  private chats: SavedChat[];
  private activeId: string;
  private chain: Promise<void> = Promise.resolve();
  constructor(private state: Memento) {
    // First run after the Kairo rename: carry the old chats over (the old key is left untouched).
    const saved = state.get<{ activeId?: string; chats?: SavedChat[] }>(CHATS_KEY) ?? state.get<{ activeId?: string; chats?: SavedChat[] }>(LEGACY_CHATS_KEY, {}) ?? {};
    this.chats = Array.isArray(saved.chats) ? saved.chats.filter(c => typeof c?.id === "string" && Array.isArray(c.entries) && Array.isArray(c.messages)) : [];
    for (const chat of this.chats) if (Array.isArray(chat.turnReviews)) chat.turnReviews = chat.turnReviews.map(r => r.status === "running" ? { ...r, status: "error", error: "Review was interrupted by a restart. Ask Kairo to review the turn again." } : r);
    this.activeId = this.chats.some(c => c.id === saved.activeId) ? saved.activeId! : (this.chats[0]?.id || "");
    if (!this.activeId) this.create();
  }
  current(): SavedChat { return this.chats.find(c => c.id === this.activeId)!; }
  all(): SavedChat[] { return this.chats; }
  get(id: string): SavedChat | undefined { return this.chats.find(c => c.id === id); }
  touch(id: string): void { const c = this.get(id); if (c) c.updatedAt = Date.now(); }
  /** Saved chats, newest first. Empty chats are left out unless `keep` says they matter (running or queued). */
  list(keep: (id: string) => boolean = () => false): ChatSummary[] {
    return this.chats.filter(c => c.entries.length || c.messages.length || c.pending || c.turns?.length || c.chatgptLinked || keep(c.id)).slice().sort((a,b) => b.updatedAt-a.updatedAt).map(c => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, count: c.entries.length }));
  }
  /** Open a new empty chat (the current one is reused when it is still empty and not busy). */
  create(keep: (id: string) => boolean = () => false): SavedChat {
    const current = this.chats.find(c => c.id === this.activeId);
    if (current && this.isEmpty(current) && !keep(current.id)) return current;
    const chat = this.createDetached();
    this.activeId = chat.id; return chat;
  }
  /** A new chat that is not opened (a message queued "in a new chat"). */
  createDetached(title = "New conversation"): SavedChat {
    const chat: SavedChat = { id: randomUUID(), title: title.replace(/\s+/g, " ").trim().slice(0, 80) || "New conversation", updatedAt: Date.now(), entries: [], messages: [], imageRefs: [] };
    this.chats.push(chat); return chat;
  }
  /** Open another chat. The one being left is dropped only if it is empty and nothing runs or waits in it. */
  select(id: string, keep: (id: string) => boolean = () => false): SavedChat | null {
    const target = this.chats.find(c => c.id === id); if (!target) return null;
    const previous = this.current();
    if (previous && previous.id !== id && this.isEmpty(previous) && !keep(previous.id)) this.chats = this.chats.filter(c => c.id !== previous.id);
    this.activeId = id; return target;
  }
  private isEmpty(c: SavedChat): boolean { return !c.entries.length && !c.messages.length && !c.pending && !c.turns?.length && !c.chatgptLinked; }
  delete(id: string): boolean {
    if (!this.chats.some(c => c.id === id)) return false;
    this.chats = this.chats.filter(c => c.id !== id);
    if (this.activeId === id) { this.activeId = ""; const chat = this.createDetached(); this.activeId = chat.id; }
    return true;
  }
  setEntries(id: string, entries: UiHistEntry[]): void {
    const c = this.chats.find(c => c.id === id); if (!c || !Array.isArray(entries)) return;
    c.entries = entries; c.updatedAt = Date.now();
    const first = entries.find(e => e.kind === "user" && e.text?.trim());
    if (first && first.kind === "user") c.title = first.text.replace(/\s+/g, " ").trim().slice(0, 80);
  }
  setConversation(id: string, messages: ChatMessage[], imageRefs: [string,string][]): void {
    const c = this.chats.find(c => c.id === id); if (!c) return;
    c.messages = messages; c.imageRefs = imageRefs; c.updatedAt = Date.now();
  }
  async save(): Promise<void> {
    // Clone before enqueueing so later chat switches cannot redirect a pending write.
    const value = JSON.parse(JSON.stringify({ activeId: this.activeId, chats: this.chats }));
    this.chain = this.chain.catch(() => {}).then(async () => { await this.state.update(CHATS_KEY, value); });
    return this.chain;
  }
}
