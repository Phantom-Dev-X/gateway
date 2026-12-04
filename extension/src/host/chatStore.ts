import type { Memento } from "vscode";
import type { ChatMessage, ChatSummary, UiHistEntry } from "../shared/protocol";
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
  /** Summary of the previous task, added to the system prompt of this chat. */
  carryover?: string;
  /** When the user marked the task complete. */
  completedAt?: number;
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
    this.activeId = this.chats.some(c => c.id === saved.activeId) ? saved.activeId! : (this.chats[0]?.id || "");
    if (!this.activeId) this.create();
  }
  current(): SavedChat { return this.chats.find(c => c.id === this.activeId)!; }
  all(): SavedChat[] { return this.chats; }
  get(id: string): SavedChat | undefined { return this.chats.find(c => c.id === id); }
  touch(id: string): void { const c = this.get(id); if (c) c.updatedAt = Date.now(); }
  list(): ChatSummary[] {
    return this.chats.filter(c => c.entries.length || c.messages.length).slice().sort((a,b) => b.updatedAt-a.updatedAt).map(c => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, count: c.entries.length }));
  }
  create(): SavedChat {
    const current = this.chats.find(c => c.id === this.activeId);
    if (current && !current.entries.length && !current.messages.length) return current;
    const chat: SavedChat = { id: randomUUID(), title: "New conversation", updatedAt: Date.now(), entries: [], messages: [], imageRefs: [] };
    this.chats.push(chat); this.activeId = chat.id; return chat;
  }
  select(id: string): SavedChat | null {
    const target = this.chats.find(c => c.id === id); if (!target) return null;
    const previous = this.current();
    if (previous.id !== id && !previous.entries.length && !previous.messages.length) this.chats = this.chats.filter(c => c.id !== previous.id);
    this.activeId = id; return target;
  }
  delete(id: string): boolean {
    if (!this.chats.some(c => c.id === id)) return false;
    this.chats = this.chats.filter(c => c.id !== id);
    if (this.activeId === id) { this.activeId = ""; this.create(); }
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
