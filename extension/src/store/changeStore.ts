import * as fsp from "fs/promises";
import * as path from "path";
import { randomBytes } from "crypto";
import { BlobStore } from "./blobStore";
import { SearchIndex, keyTerms } from "./searchIndex";
import { lineStats, sideBySide, unifiedDiff, DiffRow } from "./diff";

/**
 * Workspace-wide change history: every file version Kairo or you produce, grouped by request
 * (AI) or editing session (you), with checkpoints you can restore to.
 *
 * Model: an append-only log of change records {path, before, after} (content hashes in the blob
 * store; null = file absent). A checkpoint is just "the log position at that moment", so the
 * state of a file at checkpoint C is the `before` of its first change after C. Restoring is exact
 * and needs no full-workspace snapshots. Restores are recorded as changes too, so they can be undone.
 *
 * Retention: old history is sealed (records and checkpoints before a cut are dropped, unreferenced
 * blobs deleted). Sealed checkpoints can no longer be restored; everything after them still can.
 */

export type ChangeSource = "ai" | "human" | "external" | "restore";

export interface ChangeRecord {
  seq: number;
  id: string;
  ts: number;
  /** Workspace-relative path with forward slashes. */
  path: string;
  before: string | null;
  after: string | null;
  source: ChangeSource;
  tool?: string;
  chatId?: string;
  turnId?: string;
  /** The request that caused an AI change (first 160 chars). */
  task?: string;
  /** Human editing session (consecutive saves are merged into one record per file). */
  sessionId?: string;
  endTs?: number;
  saves?: number;
  added: number;
  removed: number;
  /** Distinctive words of the changed lines (for search). */
  terms?: string[];
  /** When you looked at this change (opened its diff or marked it reviewed). */
  reviewedAt?: number;
}

export interface Checkpoint {
  id: string;
  /** Log position: every change with seq > this happened after the checkpoint. */
  seq: number;
  ts: number;
  chatId: string;
  turnId: string;
  phase: "before" | "after" | "restore";
  label: string;
  /** Model conversation length at this point (for "restore chat"). */
  historyLen: number;
}

export interface ChangeContext { chatId: string; turnId: string; task: string }

export interface RetentionPolicy {
  /** Restorable checkpoints to keep (older ones are sealed). */
  maxCheckpoints: number;
  maxDays: number;
  /** Compressed blob storage budget. */
  maxBytes: number;
}

export interface ChangeGroupFile { path: string; added: number; removed: number; ids: string[]; created: boolean; deleted: boolean; reviewed: boolean }
export interface ChangeGroup {
  key: string;
  kind: ChangeSource;
  title: string;
  chatId?: string;
  turnId?: string;
  start: number;
  end: number;
  files: ChangeGroupFile[];
  reviewed: boolean;
}

export interface RestorePlan {
  checkpoint: Checkpoint;
  /** Files that will be written: `to` is the content at the checkpoint (null = delete). */
  targets: { path: string; to: string | null }[];
  /** Files whose changes since the checkpoint include your own edits (or untracked edits). */
  humanPaths: string[];
  /** Files changed on disk without a record (another tool); recorded before restoring. */
  drift: { path: string; known: string | null; current: string | null }[];
  skipped: string[];
}

/** Writes a file (null = delete). Throws to refuse (e.g. the editor has unsaved changes). */
export type FileWriter = (rel: string, content: Buffer | null) => Promise<void>;

type LogLine =
  | ({ t: "c" } & ChangeRecord)
  | { t: "u"; id: string; after: string | null; endTs: number; saves: number; added: number; removed: number }
  | ({ t: "k" } & Checkpoint)
  | { t: "seal"; seq: number }
  | { t: "rv"; ids: string[]; ts: number };

const rid = (prefix: string) => `${prefix}_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

export class ChangeStore {
  readonly blobs: BlobStore;
  private records: ChangeRecord[] = [];
  private byId = new Map<string, ChangeRecord>();
  private byPath = new Map<string, ChangeRecord[]>();
  private checkpoints: Checkpoint[] = [];
  private cpById = new Map<string, Checkpoint>();
  private index = new SearchIndex();
  private seq = 0;
  /** Records with seq <= sealedSeq were compacted away. */
  private sealedSeq = 0;
  private context: ChangeContext | null = null;
  private session: { id: string; lastTs: number } | null = null;
  private chain: Promise<void> = Promise.resolve();
  private readonly logFile: string;
  /** Paths Kairo is writing right now: their save events are not human edits. */
  readonly writing = new Set<string>();

  constructor(private readonly dir: string, private readonly root: string, private readonly sessionWindowMs = 3 * 60 * 1000) {
    this.blobs = new BlobStore(path.join(dir, "blobs"));
    this.logFile = path.join(dir, "changes.jsonl");
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    await this.blobs.init();
    const text = await fsp.readFile(this.logFile, "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { this.replay(JSON.parse(line)); } catch { /* a torn last line after a crash */ }
    }
  }

  private replay(l: LogLine) {
    if (l.t === "c") { const { t, ...r } = l; this.addRecord(r as ChangeRecord); }
    else if (l.t === "u") { const r = this.byId.get(l.id); if (r) Object.assign(r, { after: l.after, endTs: l.endTs, saves: l.saves, added: l.added, removed: l.removed }); }
    else if (l.t === "k") { const { t, ...c } = l; this.addCheckpoint(c as Checkpoint); }
    else if (l.t === "seal") this.sealedSeq = Math.max(this.sealedSeq, l.seq);
    else if (l.t === "rv") for (const id of l.ids || []) { const r = this.byId.get(id); if (r) r.reviewedAt = l.ts; }
  }

  private addRecord(r: ChangeRecord) {
    this.records.push(r);
    this.byId.set(r.id, r);
    const list = this.byPath.get(r.path) || [];
    list.push(r);
    this.byPath.set(r.path, list);
    this.index.add(r.id, `${r.path} ${r.task || ""} ${r.tool || ""} ${r.source} ${(r.terms || []).join(" ")}`);
    this.seq = Math.max(this.seq, r.seq);
  }

  private addCheckpoint(c: Checkpoint) {
    this.checkpoints.push(c);
    this.cpById.set(c.id, c);
  }

  private append(line: LogLine): Promise<void> {
    const text = JSON.stringify(line) + "\n";
    this.chain = this.chain.catch(() => {}).then(() => fsp.appendFile(this.logFile, text));
    return this.chain;
  }

  /** Wait for pending log writes (tests, shutdown). */
  flush(): Promise<void> { return this.chain.catch(() => {}); }

  /* ------------------------------ paths ------------------------------ */

  rel(abs: string): string | null {
    const r = path.relative(this.root, abs);
    if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
    return r.split(path.sep).join("/");
  }
  abs(rel: string): string { return path.join(this.root, ...rel.split("/")); }

  async readDisk(rel: string): Promise<Buffer | null> {
    try { return await fsp.readFile(this.abs(rel)); } catch { return null; }
  }

  /* ------------------------------ recording ------------------------------ */

  setContext(ctx: ChangeContext | null) { this.context = ctx; }
  getContext(): ChangeContext | null { return this.context; }

  last(rel: string): ChangeRecord | undefined { return this.byPath.get(rel)?.at(-1); }
  /** Last known content hash: undefined when Kairo has never seen the file change. */
  knownHash(rel: string): string | null | undefined { const r = this.last(rel); return r ? r.after : undefined; }
  isTracked(rel: string): boolean { return this.byPath.has(rel); }

  private async record(rel: string, before: Buffer | null, after: Buffer | null, source: ChangeSource, extra: Partial<ChangeRecord> = {}): Promise<ChangeRecord | null> {
    const beforeHash = before ? await this.blobs.put(before) : null;
    const afterHash = after ? await this.blobs.put(after) : null;
    if (beforeHash === afterHash) return null;
    const { added, removed, changed } = lineStats(before, after);
    const r: ChangeRecord = { seq: ++this.seq, id: rid("ch"), ts: Date.now(), path: rel, before: beforeHash, after: afterHash, source, added, removed, terms: keyTerms(changed, 60), ...extra };
    if (source !== "human") this.session = null;
    this.addRecord(r);
    void this.append({ t: "c", ...r });
    return r;
  }

  /** A file change made by Kairo's tools, tagged with the current request. */
  recordAi(rel: string, before: Buffer | null, after: Buffer | null, tool: string): Promise<ChangeRecord | null> {
    const c = this.context;
    return this.record(rel, before, after, "ai", { tool, ...(c ? { chatId: c.chatId, turnId: c.turnId, task: c.task.slice(0, 160) } : {}) });
  }

  /** A change made outside VS Code saves (another tool, git…), found by comparing disk to the log. */
  recordExternal(rel: string, before: Buffer | null, after: Buffer | null): Promise<ChangeRecord | null> {
    return this.record(rel, before, after, "external");
  }

  /**
   * You saved a file. Consecutive saves within the session window merge into one record per file
   * (diff = before the session → latest save); saves close together across files share a session.
   * Never merged with AI or restore records.
   */
  async recordHumanSave(rel: string, diskBefore: Buffer | null | undefined, after: Buffer): Promise<ChangeRecord | null> {
    const afterHash = BlobStore.hash(after);
    const last = this.last(rel);
    if (last && last.after === afterHash) return null; // Kairo's own save, or nothing changed
    let before: Buffer | null = diskBefore === undefined ? (last?.after ? await this.blobs.get(last.after) : null) : diskBefore;
    // The file changed on disk since the last record (another tool): record that step first.
    if (last && diskBefore !== undefined) {
      const diskHash = diskBefore ? BlobStore.hash(diskBefore) : null;
      if (diskHash !== last.after) {
        await this.recordExternal(rel, last.after ? await this.blobs.get(last.after) : null, diskBefore);
        before = diskBefore;
      }
    }
    const now = Date.now();
    const open = this.session && now - this.session.lastTs <= this.sessionWindowMs ? this.session : null;
    const latest = this.last(rel);
    if (open && latest && latest.source === "human" && latest.sessionId === open.id && latest.seq === this.seq) {
      // Merge into the open record for this file (only when nothing else was logged since).
      latest.after = await this.blobs.put(after);
      latest.endTs = now;
      latest.saves = (latest.saves || 1) + 1;
      const stats = lineStats(latest.before ? await this.blobs.get(latest.before) : null, after);
      latest.added = stats.added; latest.removed = stats.removed;
      open.lastTs = now;
      void this.append({ t: "u", id: latest.id, after: latest.after, endTs: now, saves: latest.saves, added: latest.added, removed: latest.removed });
      return latest;
    }
    if (open && latest && latest.source === "human" && latest.sessionId === open.id) {
      // Same session but other files were saved in between: a new record in the same session.
      open.lastTs = now;
      return this.record(rel, before, after, "human", { sessionId: open.id, saves: 1, endTs: now });
    }
    this.session = open || { id: rid("s"), lastTs: now };
    this.session.lastTs = now;
    return this.record(rel, before, after, "human", { sessionId: this.session.id, saves: 1, endTs: now });
  }

  /* ------------------------------ checkpoints ------------------------------ */

  checkpoint(c: Omit<Checkpoint, "id" | "seq" | "ts">): Checkpoint {
    this.session = null; // a checkpoint always closes the editing session
    const cp: Checkpoint = { id: rid("cp"), seq: this.seq, ts: Date.now(), ...c };
    this.addCheckpoint(cp);
    void this.append({ t: "k", ...cp });
    return cp;
  }

  getCheckpoint(id: string): Checkpoint | undefined { return this.cpById.get(id); }
  isRestorable(cp: Checkpoint | undefined): boolean { return !!cp && cp.seq >= this.sealedSeq; }
  /** Ids of checkpoints that were sealed by retention (still referenced by old chat entries). */
  sealedIds(ids: string[]): string[] { return ids.filter((id) => { const cp = this.cpById.get(id); return !cp || !this.isRestorable(cp); }); }

  private after(seq: number): ChangeRecord[] {
    let lo = 0, hi = this.records.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.records[mid].seq <= seq) lo = mid + 1; else hi = mid; }
    return this.records.slice(lo);
  }

  /** Files changed after a checkpoint, by any source. */
  changedSince(cpId: string): ChangeRecord[] {
    const cp = this.cpById.get(cpId);
    return cp ? this.after(cp.seq) : [];
  }

  /** What restoring files to a checkpoint would do. Reads the disk to catch untracked edits. */
  async planRestore(cpId: string, keepHumanEdits = false): Promise<RestorePlan | { sealed: true }> {
    const cp = this.cpById.get(cpId);
    // Checkpoint ids only come from this store: an unknown id was sealed by retention.
    if (!cp || !this.isRestorable(cp)) return { sealed: true };
    const later = this.after(cp.seq);
    const perPath = new Map<string, { target: string | null; human: boolean; last: string | null }>();
    for (const r of later) {
      const e = perPath.get(r.path);
      if (!e) perPath.set(r.path, { target: r.before, human: r.source === "human" || r.source === "external", last: r.after });
      else { e.human ||= r.source === "human" || r.source === "external"; e.last = r.after; }
    }
    const plan: RestorePlan = { checkpoint: cp, targets: [], humanPaths: [], drift: [], skipped: [] };
    for (const [p, e] of perPath) {
      const disk = await this.readDisk(p);
      const current = disk ? BlobStore.hash(disk) : null;
      if (current !== e.last) { plan.drift.push({ path: p, known: e.last, current }); e.human = true; }
      if (e.human) plan.humanPaths.push(p);
      if (current === e.target) continue;
      if (keepHumanEdits && e.human) { plan.skipped.push(p); continue; }
      plan.targets.push({ path: p, to: e.target });
    }
    return plan;
  }

  /**
   * Restore files to a checkpoint. Untracked edits are recorded first and a "before restore"
   * checkpoint is created, so the restore itself can be undone.
   */
  async applyRestore(plan: RestorePlan, write: FileWriter, ctx: { chatId: string; turnId: string; historyLen: number }): Promise<{ undo: Checkpoint; restored: string[]; failed: { path: string; error: string }[] }> {
    for (const d of plan.drift) {
      await this.recordExternal(d.path, d.known ? await this.blobs.get(d.known) : null, await this.readDisk(d.path));
    }
    const undo = this.checkpoint({ ...ctx, phase: "restore", label: `Before restoring to “${plan.checkpoint.label}”` });
    const restored: string[] = []; const failed: { path: string; error: string }[] = [];
    for (const t of plan.targets) {
      const r = await this.writeAndRecord(t.path, t.to, write, "restore");
      if (r === true) restored.push(t.path); else failed.push({ path: t.path, error: r });
    }
    return { undo, restored, failed };
  }

  private async writeAndRecord(rel: string, toHash: string | null, write: FileWriter, tool: string): Promise<true | string> {
    try {
      const content = toHash ? await this.blobs.get(toHash) : null;
      if (toHash && !content) return "the stored version is missing";
      const before = await this.readDisk(rel);
      this.writing.add(rel);
      try { await write(rel, content); } finally { this.writing.delete(rel); }
      await this.record(rel, before, content, "restore", { tool, ...(this.context ? { chatId: this.context.chatId, turnId: this.context.turnId } : {}) });
      return true;
    } catch (e: any) {
      return e?.message ? String(e.message) : String(e);
    }
  }

  /**
   * Undo specific changes (one request, one file…). A file is only reverted when it still holds
   * exactly what those changes produced; later edits by you or another request are never discarded.
   */
  async revert(ids: string[], write: FileWriter, ctx: { chatId: string; turnId: string; historyLen: number; label: string }): Promise<{ undo?: Checkpoint; reverted: string[]; conflicts: { path: string; reason: string }[] }> {
    const chosen = ids.map((id) => this.byId.get(id)).filter((r): r is ChangeRecord => !!r).sort((a, b) => a.seq - b.seq);
    const perPath = new Map<string, ChangeRecord[]>();
    for (const r of chosen) perPath.set(r.path, [...(perPath.get(r.path) || []), r]);
    const conflicts: { path: string; reason: string }[] = [];
    const todo: { path: string; to: string | null }[] = [];
    for (const [p, list] of perPath) {
      const lastChosen = list.at(-1)!;
      const laterOther = (this.byPath.get(p) || []).filter((r) => r.seq > lastChosen.seq && !list.includes(r));
      if (laterOther.length) { conflicts.push({ path: p, reason: `changed again later (${laterOther.map((r) => r.source === "ai" ? "by another request" : r.source === "human" ? "by you" : "outside VS Code").join(", ")})` }); continue; }
      const disk = await this.readDisk(p);
      if ((disk ? BlobStore.hash(disk) : null) !== lastChosen.after) { conflicts.push({ path: p, reason: "the file was edited since (unrecorded changes)" }); continue; }
      todo.push({ path: p, to: list[0].before });
    }
    if (!todo.length) return { reverted: [], conflicts };
    const undo = this.checkpoint({ chatId: ctx.chatId, turnId: ctx.turnId, historyLen: ctx.historyLen, phase: "restore", label: `Before reverting ${ctx.label}` });
    const reverted: string[] = [];
    for (const t of todo) {
      const r = await this.writeAndRecord(t.path, t.to, write, "revert");
      if (r === true) reverted.push(t.path); else conflicts.push({ path: t.path, reason: r });
    }
    return { undo, reverted, conflicts };
  }

  /* ------------------------------ queries ------------------------------ */

  get(id: string): ChangeRecord | undefined { return this.byId.get(id); }

  list(f: { chatId?: string; turnId?: string; path?: string; source?: ChangeSource | "ai_or_restore"; sinceSeq?: number; query?: string; limit?: number } = {}): ChangeRecord[] {
    let pool: ChangeRecord[] = f.path ? (this.byPath.get(f.path) || []) : this.records;
    if (f.query) { const hits = new Set(this.index.search(f.query, 200).map((h) => h.id)); pool = pool.filter((r) => hits.has(r.id)); }
    const out: ChangeRecord[] = [];
    for (let i = pool.length - 1; i >= 0 && out.length < (f.limit ?? 200); i--) {
      const r = pool[i];
      if (f.chatId && r.chatId !== f.chatId) continue;
      if (f.turnId && r.turnId !== f.turnId) continue;
      if (f.sinceSeq !== undefined && r.seq <= f.sinceSeq) continue;
      if (f.source && (f.source === "ai_or_restore" ? !(r.source === "ai" || r.source === "restore") : r.source !== f.source)) continue;
      out.push(r);
    }
    return out;
  }

  /** Your edits (and untracked ones) since Kairo's last change. */
  humanSinceLastAi(): ChangeRecord[] {
    let lastAi = 0;
    for (let i = this.records.length - 1; i >= 0; i--) if (this.records[i].source === "ai") { lastAi = this.records[i].seq; break; }
    return this.after(lastAi).filter((r) => r.source === "human" || r.source === "external");
  }

  lastSeq(): number { return this.seq; }

  /** Only Kairo's changes need review (until you open their diff or mark them); yours, restores and outside changes don't. */
  isReviewed(r: ChangeRecord): boolean { return r.source !== "ai" || !!r.reviewedAt; }

  /** Mark changes as reviewed (opening a diff does this for the changes shown). Returns how many were new. */
  markReviewed(ids: string[]): number {
    const ts = Date.now();
    const fresh = ids.map((id) => this.byId.get(id)).filter((r): r is ChangeRecord => !!r && !this.isReviewed(r));
    if (!fresh.length) return 0;
    for (const r of fresh) r.reviewedAt = ts;
    void this.append({ t: "rv", ids: fresh.map((r) => r.id), ts });
    return fresh.length;
  }

  /** How many of Kairo's changes are still unreviewed. */
  unreviewedCount(filter?: { chatId?: string }): number {
    let n = 0;
    for (const r of this.records) if ((!filter?.chatId || r.chatId === filter.chatId) && !this.isReviewed(r)) n++;
    return n;
  }

  /** History grouped by request (AI) or editing session (you), newest first. */
  groups(limit = 80, filter?: { chatId?: string }): ChangeGroup[] {
    const groups = new Map<string, ChangeGroup>();
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (filter?.chatId && r.chatId !== filter.chatId) continue;
      const key = r.source === "ai" ? `t:${r.turnId || r.id}` : r.source === "human" ? `s:${r.sessionId || r.id}` : r.source === "restore" ? `r:${r.turnId || ""}:${r.tool}:${Math.floor(r.ts / 60000)}` : `x:${Math.floor(r.ts / 300000)}`;
      let g = groups.get(key);
      if (!g) {
        if (groups.size >= limit) break;
        g = { key, kind: r.source, reviewed: true, title: r.source === "ai" ? (r.task || "Kairo request") : r.source === "human" ? "Your edits" : r.source === "restore" ? (r.tool === "revert" ? "Reverted changes" : "Restored a checkpoint") : "Changed outside VS Code", chatId: r.chatId, turnId: r.turnId, start: r.ts, end: r.endTs || r.ts, files: [] };
        groups.set(key, g);
      }
      g.start = Math.min(g.start, r.ts);
      g.end = Math.max(g.end, r.endTs || r.ts);
      let f = g.files.find((x) => x.path === r.path);
      if (!f) { f = { path: r.path, added: 0, removed: 0, ids: [], created: false, deleted: false, reviewed: true }; g.files.push(f); }
      if (!this.isReviewed(r)) f.reviewed = false;
      f.added += r.added; f.removed += r.removed; f.ids.unshift(r.id);
    }
    for (const g of groups.values()) {
      for (const f of g.files) {
        const first = this.byId.get(f.ids[0])!, last = this.byId.get(f.ids.at(-1)!)!;
        f.created = first.before === null && last.after !== null;
        f.deleted = last.after === null;
      }
      g.reviewed = g.files.every((f) => f.reviewed);
    }
    return [...groups.values()].filter((g) => g.files.some((f) => {
      const first = this.byId.get(f.ids[0])!, last = this.byId.get(f.ids.at(-1)!)!;
      return first.before !== last.after;
    }));
  }

  /** Before/after content for a set of records of one file (earliest before → latest after). */
  async contents(ids: string[], rel: string): Promise<{ before: Buffer | null; after: Buffer | null } | null> {
    const list = ids.map((id) => this.byId.get(id)).filter((r): r is ChangeRecord => !!r && r.path === rel).sort((a, b) => a.seq - b.seq);
    if (!list.length) return null;
    return {
      before: list[0].before ? await this.blobs.get(list[0].before) : null,
      after: list.at(-1)!.after ? await this.blobs.get(list.at(-1)!.after!) : null,
    };
  }

  async sideBySide(ids: string[], rel: string): Promise<{ rows: DiffRow[]; binary?: boolean; tooLarge?: boolean; missing?: boolean }> {
    const c = await this.contents(ids, rel);
    return c ? sideBySide(c.before, c.after) : { rows: [], missing: true };
  }

  /** Unified diff for records (grouped per file). */
  async unified(records: ChangeRecord[], maxChars = 12000): Promise<string> {
    const byFile = new Map<string, string[]>();
    for (const r of records) byFile.set(r.path, [...(byFile.get(r.path) || []), r.id]);
    const parts: string[] = [];
    let budget = maxChars;
    for (const [p, ids] of byFile) {
      const c = await this.contents(ids, p);
      if (!c) continue;
      const d = unifiedDiff(p, c.before, c.after, Math.max(1500, budget));
      parts.push(d);
      budget -= d.length;
      if (budget <= 0) { parts.push(`… ${byFile.size - parts.length} more file(s) not shown; ask for one path.`); break; }
    }
    return parts.join("\n");
  }

  /** Content of a file at a checkpoint (undefined = unchanged since, read the disk). */
  async stateAt(cpId: string, rel: string): Promise<Buffer | null | undefined> {
    const cp = this.cpById.get(cpId);
    if (!cp) return undefined;
    const first = (this.byPath.get(rel) || []).find((r) => r.seq > cp.seq);
    if (!first) return undefined;
    return first.before ? await this.blobs.get(first.before) : null;
  }

  search(query: string, limit = 20): ChangeRecord[] {
    return this.index.search(query, limit).map((h) => this.byId.get(h.id)!).filter(Boolean);
  }

  stats() {
    const oldest = this.checkpoints.find((c) => this.isRestorable(c));
    return { records: this.records.length, checkpoints: this.checkpoints.filter((c) => this.isRestorable(c)).length, oldestRestorable: oldest?.ts ?? null, sealedSeq: this.sealedSeq };
  }

  /* ------------------------------ retention ------------------------------ */

  /**
   * Seal old history: keep the newest `maxCheckpoints` checkpoints within `maxDays`, and shrink
   * further while blobs exceed `maxBytes` (always keeping at least 5). Rewrites the log compactly.
   */
  /**
   * `keep(cp)` = false lets a checkpoint go early (e.g. requests of a task you marked complete).
   * Only a prefix of history can be dropped, so the oldest checkpoint still wanted sets the cut.
   * `extraLive` = blob hashes used by other stores sharing the blob directory.
   */
  async prune(policy: RetentionPolicy, keep: (cp: Checkpoint) => boolean = () => true, extraLive: () => string[] = () => []): Promise<{ sealedRecords: number; sealedCheckpoints: number; freedBytes: number }> {
    const restorable = this.checkpoints.filter((c) => this.isRestorable(c)).sort((a, b) => b.seq - a.seq || b.ts - a.ts);
    const minAge = Date.now() - policy.maxDays * 86400000;
    let kept = restorable.filter((c, i) => i < policy.maxCheckpoints && c.ts >= minAge && keep(c));
    const oldestKept = kept.length ? Math.min(...kept.map((c) => c.seq)) : this.seq;
    const result = await this.sealAt(oldestKept, extraLive);
    let freed = result.freedBytes;
    kept.sort((a, b) => b.seq - a.seq);
    while ((await this.blobs.sizeOnDisk()) > policy.maxBytes && kept.length > 5) {
      kept = kept.slice(0, Math.max(5, Math.floor(kept.length / 2)));
      const more = await this.sealAt(kept.at(-1)!.seq, extraLive);
      result.sealedRecords += more.sealedRecords; result.sealedCheckpoints += more.sealedCheckpoints; freed += more.freedBytes;
    }
    return { ...result, freedBytes: freed };
  }

  /** Make everything up to now non-restorable ("Clear undo history"). */
  sealAll(extraLive: () => string[] = () => []) { return this.sealAt(this.seq, extraLive); }

  private async sealAt(cut: number, extraLive: () => string[] = () => []): Promise<{ sealedRecords: number; sealedCheckpoints: number; freedBytes: number }> {
    if (cut <= this.sealedSeq) return { sealedRecords: 0, sealedCheckpoints: 0, freedBytes: 0 };
    const beforeRecords = this.records.length, beforeCps = this.checkpoints.length;
    this.sealedSeq = cut;
    this.records = this.records.filter((r) => r.seq > cut);
    this.byId.clear(); this.byPath.clear(); this.index = new SearchIndex();
    const kept = this.records; this.records = [];
    for (const r of kept) this.addRecord(r);
    this.checkpoints = this.checkpoints.filter((c) => c.seq >= cut);
    // Sealed checkpoint ids stay out of cpById, so old chat entries report them as sealed.
    this.cpById = new Map(this.checkpoints.map((c) => [c.id, c]));
    await this.rewriteLog();
    const live = new Set<string>(extraLive());
    for (const r of this.records) { if (r.before) live.add(r.before); if (r.after) live.add(r.after); }
    const freedBytes = await this.blobs.collect(live);
    return { sealedRecords: beforeRecords - this.records.length, sealedCheckpoints: beforeCps - this.checkpoints.length, freedBytes };
  }

  private rewriteLog(): Promise<void> {
    const lines: LogLine[] = [{ t: "seal", seq: this.sealedSeq }, ...this.records.map((r) => ({ t: "c" as const, ...r })), ...this.checkpoints.map((c) => ({ t: "k" as const, ...c }))];
    const body = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
    this.chain = this.chain.catch(() => {}).then(async () => {
      const tmp = `${this.logFile}.tmp`;
      await fsp.writeFile(tmp, body);
      await fsp.rename(tmp, this.logFile);
    });
    return this.chain;
  }
}
