import type { Memento } from "vscode";
import type { ChatMessage, UiHistEntry } from "./types";
import { randomUUID } from "crypto";

export interface SavedChat {
  id: string; title: string; updatedAt: number; entries: UiHistEntry[];
  messages: ChatMessage[]; imageRefs: [string, string][];
}
export interface ChatSummary { id: string; title: string; updatedAt: number; count: number }

/** Workspace-local state, not project files or globally shared chat state. */
export class ChatStore {
  private chats: SavedChat[];
  private activeId: string;
  private chain: Promise<void> = Promise.resolve();
  constructor(private state: Memento) {
    const saved = state.get<{ activeId?: string; chats?: SavedChat[] }>("studioIndexCoder.sessions.v1", {});
    this.chats = Array.isArray(saved.chats) ? saved.chats.filter(c => typeof c?.id === "string" && Array.isArray(c.entries) && Array.isArray(c.messages)) : [];
    this.activeId = this.chats.some(c => c.id === saved.activeId) ? saved.activeId! : (this.chats[0]?.id || "");
    if (!this.activeId) this.create();
  }
  current(): SavedChat { return this.chats.find(c => c.id === this.activeId)!; }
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
    this.chain = this.chain.catch(() => {}).then(async () => { await this.state.update("studioIndexCoder.sessions.v1", value); });
    return this.chain;
  }
}
