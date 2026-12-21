import * as vscode from "vscode";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { ChangeStore, ChangeRecord, ChangeGroup, Checkpoint, FileWriter, RestorePlan } from "../store/changeStore";
import { ArchiveStore } from "../store/archiveStore";
import { SearchIndex } from "../store/searchIndex";
import { setFileWriteObserver, registerExtraTool, rememberSeen, forgetSeen, ToolResult } from "../tools/index";
import type { ChatMessage } from "../shared/protocol";
import type { SavedChat } from "./chatStore";
import * as config from "./config";

/** Folders whose files are never recorded (dependencies, build output, VCS internals). */
const IGNORED_DIR = /(^|\/)(node_modules|\.git|out|dist|build|\.next|\.nuxt|coverage|target|__pycache__|\.venv|venv|\.cache|\.turbo|\.parcel-cache)(\/|$)/;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const MAX_COMMAND_FILES = 300;

export interface HistoryHost {
  currentChatId(): string;
  /** The request in progress (tools tag changes with it). */
  currentTurnId(): string | undefined;
  /** The previous finished request of the open chat (undo_changes scope "last_request"). */
  previousTurnId(): string | undefined;
  historyLen(): number;
  chats(): SavedChat[];
  /** Show a "restored/reverted" line in the chat, with an Undo button when undoCp is set. */
  note(text: string, undoCp?: string): void;
}

const msgText = (m: ChatMessage): string => {
  const c: any = m.content;
  const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text || "").join(" ") : "";
  const calls = (m.tool_calls || []).map((t) => `${t.function?.name}(${String(t.function?.arguments || "").slice(0, 300)})`).join(" ");
  return [text, calls].filter(Boolean).join(" ");
};

const time = (ts: number) => new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const who = (r: ChangeRecord) => r.source === "ai" ? `kairo(${r.tool || "edit"})` : r.source === "human" ? `user${(r.saves || 1) > 1 ? ` ×${r.saves} saves` : ""}` : r.source === "restore" ? `restore(${r.tool || ""})` : "external";

/**
 * Kairo's memory on disk: the workspace change history (every AI write, your saves, files a
 * command produced) and archived conversation, plus the AI tools that read them.
 */
export class HistoryService implements vscode.Disposable {
  readonly changes: ChangeStore;
  readonly archive: ArchiveStore;
  readonly ready: Promise<void>;
  private disposables: vscode.Disposable[] = [];
  private pendingBefore = new Map<string, Buffer | null>();
  private recordChain: Promise<unknown> = Promise.resolve();
  private commandWatch: { watcher: vscode.FileSystemWatcher; touched: Map<string, "create" | "change" | "delete"> } | null = null;
  private msgIndex = new SearchIndex();
  private msgIndexed = new Map<string, number>();
  private msgDocs = new Map<string, { chatId: string; i: number; role: string; text: string }>();

  constructor(storageDir: string, private readonly root: string, private readonly host: HistoryHost) {
    this.changes = new ChangeStore(storageDir, root);
    this.archive = new ArchiveStore(storageDir, this.changes.blobs);
    this.ready = this.load();
    setFileWriteObserver({
      begin: (abs) => { const rel = this.changes.rel(abs); if (rel) this.changes.writing.add(rel); },
      end: (abs, before, after, tool, ok) => this.queue(async () => {
        const rel = this.changes.rel(abs);
        if (!rel) return;
        try { if (ok) await this.changes.recordAi(rel, before, after, tool); }
        finally { setTimeout(() => this.changes.writing.delete(rel), 1500); }
      }),
      commandStart: () => this.startCommandWatch(),
      commandEnd: (command) => this.endCommandWatch(command),
    });
    this.disposables.push(
      vscode.workspace.onWillSaveTextDocument((e) => this.onWillSave(e.document)),
      vscode.workspace.onDidSaveTextDocument((d) => void this.onDidSave(d)),
      vscode.workspace.registerTextDocumentContentProvider("kairo-version", { provideTextDocumentContent: (uri) => this.versionText(uri) }),
    );
    this.registerTools();
  }

  private async load() {
    await this.changes.init();
    await this.archive.init();
  }

  dispose() {
    setFileWriteObserver(null);
    this.commandWatch?.watcher.dispose();
    for (const d of this.disposables) d.dispose();
  }

  /** Records are applied strictly in order (an AI write, then your save of the same file…). */
  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.recordChain.catch(() => {}).then(async () => { await this.ready; return fn(); });
    this.recordChain = next;
    return next;
  }
  /** Wait until every pending record is written (before diffs, restores). */
  settle() { return this.recordChain.catch(() => {}); }

  private eligible(rel: string | null): rel is string {
    return !!rel && !IGNORED_DIR.test(rel);
  }

  /* ---------------- your saves ---------------- */

  private onWillSave(doc: vscode.TextDocument) {
    if (doc.uri.scheme !== "file" || !config.historySettings().recordHumanEdits) return;
    const rel = this.changes.rel(doc.uri.fsPath);
    if (!this.eligible(rel) || this.changes.writing.has(rel)) return;
    try {
      const st = fs.statSync(doc.uri.fsPath);
      this.pendingBefore.set(rel, st.size <= MAX_RECORD_BYTES ? fs.readFileSync(doc.uri.fsPath) : null);
    } catch { this.pendingBefore.set(rel, null); /* new file */ }
  }

  private async onDidSave(doc: vscode.TextDocument) {
    if (doc.uri.scheme !== "file" || !config.historySettings().recordHumanEdits) return;
    const rel = this.changes.rel(doc.uri.fsPath);
    if (!this.eligible(rel)) return;
    const had = this.pendingBefore.has(rel);
    const before = this.pendingBefore.get(rel);
    this.pendingBefore.delete(rel);
    if (this.changes.writing.has(rel)) return;
    await this.queue(async () => {
      const after = await fsp.readFile(doc.uri.fsPath).catch(() => null);
      if (!after || after.length > MAX_RECORD_BYTES) return;
      // The version on disk just before the save is the "before" (also for files seen the first time).
      await this.changes.recordHumanSave(rel, had ? before ?? null : undefined, after);
    });
  }

  /* ---------------- files a command touched ---------------- */

  private startCommandWatch() {
    this.commandWatch?.watcher.dispose();
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.root, "**/*"));
    const touched = new Map<string, "create" | "change" | "delete">();
    const note = (kind: "create" | "change" | "delete") => (uri: vscode.Uri) => {
      const rel = this.changes.rel(uri.fsPath);
      if (!this.eligible(rel) || touched.size >= MAX_COMMAND_FILES) return;
      const prev = touched.get(rel);
      touched.set(rel, prev === "create" && kind === "change" ? "create" : kind);
    };
    watcher.onDidCreate(note("create")); watcher.onDidChange(note("change")); watcher.onDidDelete(note("delete"));
    this.commandWatch = { watcher, touched };
  }

  private async endCommandWatch(_command: string) {
    const watch = this.commandWatch;
    if (!watch) return;
    await new Promise((r) => setTimeout(r, 400)); // late watcher events
    watch.watcher.dispose();
    if (this.commandWatch === watch) this.commandWatch = null;
    await this.queue(async () => {
      for (const [rel, kind] of watch.touched) {
        const stat = await fsp.stat(this.changes.abs(rel)).catch(() => null);
        if (stat?.isDirectory() || (stat && stat.size > MAX_RECORD_BYTES)) continue;
        const after = stat ? await fsp.readFile(this.changes.abs(rel)).catch(() => null) : null;
        const known = this.changes.knownHash(rel);
        if (known === undefined) {
          // No earlier version is known: only a newly created file can be recorded truthfully.
          if (kind === "create" && after) await this.changes.recordAi(rel, null, after, "run_command");
          continue;
        }
        const before = known ? await this.changes.blobs.get(known) : null;
        await this.changes.recordAi(rel, before, after, "run_command");
        rememberSeen(this.changes.abs(rel), after);
      }
    });
  }

  /* ---------------- writing files back ---------------- */

  /** Restores never overwrite unsaved editor changes. */
  readonly writer: FileWriter = async (rel, content) => {
    const abs = this.changes.abs(rel);
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs);
    if (open?.isDirty) throw new Error("has unsaved changes in the editor — save or revert it first");
    if (content === null) await fsp.rm(abs, { force: true });
    else { await fsp.mkdir(path.dirname(abs), { recursive: true }); await fsp.writeFile(abs, content); }
    // The model has not seen the restored bytes: a whole-file write_file must read them first.
    forgetSeen(abs);
  };

  async planRestore(cpId: string, keepHumanEdits = false): Promise<RestorePlan | { sealed: true }> {
    await this.settle();
    return this.changes.planRestore(cpId, keepHumanEdits);
  }

  async applyRestore(plan: RestorePlan) {
    return this.queue(() => this.changes.applyRestore(plan, this.writer, { chatId: this.host.currentChatId(), turnId: this.host.currentTurnId() || "", historyLen: this.host.historyLen() }));
  }

  async revert(ids: string[], label: string) {
    await this.settle();
    return this.queue(() => this.changes.revert(ids, this.writer, { chatId: this.host.currentChatId(), turnId: this.host.currentTurnId() || "", historyLen: this.host.historyLen(), label }));
  }

  /* ---------------- diffs for the UI and the editor ---------------- */

  /** kairo-version:/<hash or "none">/<path> — read-only document with a stored version. */
  private async versionText(uri: vscode.Uri): Promise<string> {
    const hash = uri.path.split("/")[1];
    if (!hash || hash === "none") return "";
    const buf = await this.changes.blobs.get(hash);
    return buf ? buf.toString("utf8") : "(this version is no longer stored)";
  }

  /** Open VS Code's own diff editor for a set of changes to one file. */
  async openNativeDiff(ids: string[], rel: string) {
    const list = ids.map((id) => this.changes.get(id)).filter((r): r is ChangeRecord => !!r && r.path === rel).sort((a, b) => a.seq - b.seq);
    if (!list.length) throw new Error("Those changes are no longer in the history.");
    const left = vscode.Uri.from({ scheme: "kairo-version", path: `/${list[0].before || "none"}/${rel}` });
    const right = vscode.Uri.from({ scheme: "kairo-version", path: `/${list.at(-1)!.after || "none"}/${rel}` });
    await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(rel)} (Kairo history)`, { preview: true });
  }

  groups(scope: "chat" | "workspace"): ChangeGroup[] {
    return this.changes.groups(80, scope === "chat" ? { chatId: this.host.currentChatId() } : undefined);
  }

  /* ---------------- retention ---------------- */

  async prune(approvedBefore: (chatId: string) => number | undefined) {
    const s = config.historySettings();
    const hour = 3600000;
    // Inside the record queue: sealing works out which blobs to keep from the records it can see,
    // and collects the rest. A record written in the middle of that would have its content deleted
    // out from under it (its undo would then fail with "the stored version is missing").
    return this.queue(() => this.changes.prune(
      { maxCheckpoints: s.maxCheckpoints, maxDays: s.maxDays, maxBytes: s.maxBytes },
      // Requests of a task you marked complete stay undoable for an hour, then may be sealed.
      (cp) => { const at = approvedBefore(cp.chatId); return !(at && cp.ts <= at && Date.now() - cp.ts > hour); },
      () => this.archive.liveBlobs(),
    ));
  }

  async clearUndoHistory() {
    return this.queue(() => this.changes.sealAll(() => this.archive.liveBlobs()));
  }

  isRestorable(cpId?: string): boolean { return !!cpId && this.changes.isRestorable(this.changes.getCheckpoint(cpId)); }

  /* ---------------- conversation search (all saved chats + archive) ---------------- */

  private refreshMessageIndex() {
    const chats = this.host.chats();
    const live = new Set(chats.map((c) => c.id));
    for (const [chatId] of this.msgIndexed) if (!live.has(chatId)) this.dropChatFromIndex(chatId);
    for (const c of chats) {
      if (this.msgIndexed.has(c.id) && this.msgIndexed.get(c.id) === c.updatedAt) continue;
      this.dropChatFromIndex(c.id);
      const base = c.archivedCount || 0;
      c.messages.forEach((m, i) => {
        if (m.role === "system" || (m.role === "tool" && msgText(m).length < 40)) return;
        const id = `${c.id}#${base + i}`;
        const text = msgText(m).slice(0, 4000);
        if (!text.trim()) return;
        this.msgDocs.set(id, { chatId: c.id, i: base + i, role: m.role, text });
        this.msgIndex.add(id, text);
      });
      this.msgIndexed.set(c.id, c.updatedAt);
    }
  }

  private dropChatFromIndex(chatId: string) {
    for (const [id, d] of this.msgDocs) if (d.chatId === chatId) { this.msgIndex.remove(id); this.msgDocs.delete(id); }
    this.msgIndexed.delete(chatId);
  }

  async recall(args: { query?: string; id?: string; part?: number }): Promise<string> {
    await this.ready;
    const chatId = this.host.currentChatId();
    const id = String(args.id || "").trim();
    if (id.startsWith("arc_")) return this.archive.recall({ id, chatId, part: args.part });
    if (/#\d+$/.test(id)) {
      this.refreshMessageIndex();
      const [cid, n] = id.split("#");
      const chat = this.host.chats().find((c) => c.id === cid);
      if (!chat) return `No saved chat ${cid}.`;
      const base = chat.archivedCount || 0;
      const i = Number(n) - base;
      const around = chat.messages.slice(Math.max(0, i - 2), i + 3);
      return `From chat “${chat.title}”:\n` + around.map((m) => `[${m.role}] ${msgText(m).slice(0, 3000)}`).join("\n\n");
    }
    const query = String(args.query || "").trim();
    const archived = await this.archive.recall({ query, chatId, maxChars: 7000 });
    if (!query) return archived;
    this.refreshMessageIndex();
    // The open chat's live messages are already in context; search the other chats.
    const hits = this.msgIndex.search(query, 6, (docId) => this.msgDocs.get(docId)?.chatId !== chatId);
    if (!hits.length) return archived;
    const titles = new Map(this.host.chats().map((c) => [c.id, c.title]));
    const lines = hits.map((h) => { const d = this.msgDocs.get(h.id)!; return `${h.id} (chat “${titles.get(d.chatId) || "untitled"}”) [${d.role}] ${d.text.replace(/\s+/g, " ").slice(0, 260)}`; });
    return `${archived}\n\nOther saved chats:\n${lines.join("\n")}\nCall recall_history with one of these ids (chatId#n) to read the surrounding messages.`;
  }

  /* ---------------- AI tools ---------------- */

  private recordsFor(args: any): ChangeRecord[] | string {
    const scope = String(args.scope || "");
    const rel = typeof args.path === "string" && args.path.trim() ? args.path.trim().replace(/\\/g, "/").replace(/^\.\//, "") : undefined;
    const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));
    if (Array.isArray(args.change_ids) && args.change_ids.length) {
      const found = args.change_ids.map((id: any) => this.changes.get(String(id))).filter(Boolean) as ChangeRecord[];
      return found.length ? found.filter((r) => !rel || r.path === rel) : "None of those change ids exist (they may be from sealed history). Use list_changes.";
    }
    const turnId = this.host.currentTurnId();
    switch (scope) {
      case "this_request": return turnId ? this.changes.list({ turnId, path: rel, limit }) : "No request is in progress.";
      case "last_request": { const t = this.host.previousTurnId(); return t ? this.changes.list({ turnId: t, path: rel, limit }) : "There is no earlier request in this chat."; }
      case "human_since_ai": return this.changes.humanSinceLastAi().filter((r) => !rel || r.path === rel).slice(-limit).reverse();
      case "workspace": return this.changes.list({ path: rel, query: args.query, limit });
      case "file": return rel ? this.changes.list({ path: rel, limit }) : "scope \"file\" needs a path.";
      default: return this.changes.list({ chatId: this.host.currentChatId(), path: rel, query: args.query, limit });
    }
  }

  private registerTools() {
    registerExtraTool("list_changes", async (args): Promise<ToolResult> => {
      await this.settle();
      const recs = this.recordsFor(args);
      if (typeof recs === "string") return { ok: false, output: recs };
      if (!recs.length) return { ok: true, output: "No recorded changes for that scope." };
      const lines = recs.map((r) => `${r.id} · ${time(r.ts)} · ${who(r)} · ${r.path}${r.before === null ? " (created)" : r.after === null ? " (deleted)" : ""} +${r.added} −${r.removed}${r.task ? ` · “${r.task.slice(0, 80)}”` : ""}`);
      return { ok: true, output: `${recs.length} change(s), newest first:\n${lines.join("\n")}\nUse get_diff with change_ids to see the exact changes.` };
    });
    registerExtraTool("get_diff", async (args): Promise<ToolResult> => {
      await this.settle();
      const recs = this.recordsFor(args);
      if (typeof recs === "string") return { ok: false, output: recs };
      if (!recs.length) return { ok: true, output: "No recorded changes for that scope." };
      return { ok: true, output: await this.changes.unified([...recs].sort((a, b) => a.seq - b.seq)) };
    });
    registerExtraTool("undo_changes", async (args): Promise<ToolResult> => {
      await this.settle();
      if (!args.change_ids?.length && !args.scope) return { ok: false, output: "undo_changes needs change_ids or a scope (this_request / last_request)." };
      const recs = this.recordsFor(args);
      if (typeof recs === "string") return { ok: false, output: recs };
      const targets = args.change_ids?.length ? recs : recs.filter((r) => r.source === "ai");
      if (!targets.length) return { ok: true, output: "Nothing to undo for that scope." };
      const label = String(args.reason || "").trim().slice(0, 120) || `${targets.length} change(s)`;
      const res = await this.revert(targets.map((r) => r.id), label);
      const parts: string[] = [];
      if (res.reverted.length) parts.push(`Reverted: ${res.reverted.join(", ")}.`);
      if (res.conflicts.length) parts.push(`Not reverted (kept, to protect later edits): ${res.conflicts.map((c) => `${c.path} — ${c.reason}`).join("; ")}.`);
      if (res.reverted.length) this.host.note(`Kairo reverted ${res.reverted.length} file${res.reverted.length === 1 ? "" : "s"}${args.reason ? ` (${label})` : ""}.`, res.undo?.id);
      return { ok: res.reverted.length > 0 || !res.conflicts.length, output: parts.join(" ") || "Nothing changed." };
    });
    registerExtraTool("recall_history", async (args): Promise<ToolResult> => {
      if (!args.query && !args.id) return { ok: false, output: "recall_history needs a query or an id." };
      return { ok: true, output: await this.recall(args) };
    });
  }
}

export type { Checkpoint };
