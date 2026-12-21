import * as vscode from "vscode";
import * as fsp from "fs/promises";
import * as path from "path";
import type { GatewayClient } from "../gateway/client";
import type { MapStateView, ToWebview } from "../shared/protocol";
import { registerExtraTool, ToolResult } from "../tools/index";
import { SKIP_DIRS, isCode } from "../workspace/files";
import { SCAN_PHASES, WorkspaceFacts, scanWorkspace } from "../workspace/scanner";
import { detectVerify, readVerifyFile, saveVerify } from "../agent/verify";
import { MapNarrative, compactMap, mapSection, narrativeMessages, parseNarrative, renderMap, summarize } from "../workspace/mapWriter";
import { localDate } from "../agent/prompts";

interface SavedMap { version: 1; createdAt: number; updatedAt: number; facts: WorkspaceFacts; narrative: MapNarrative | null }

const PHASES = [...SCAN_PHASES, "Putting the map into a simple handoff guide"];
const MANIFEST = /(^|\/)(package\.json|tsconfig\.json|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml|Makefile|Dockerfile|docker-compose\.ya?ml|compose\.ya?ml|pnpm-workspace\.yaml)$/;
const QUIET_MS = 30_000;        // background refresh waits for 30 s without file activity
const MIN_GAP_MS = 2 * 60_000;  // …and runs at most every 2 minutes
const AI_GAP_MS = 30 * 60_000;  // the AI overview is rewritten in the background at most every 30 minutes

/**
 * Workspace intelligence: a saved, reusable map of the project. Created only when the user asks
 * (Analyze workspace); afterwards refreshed quietly in the background when the structure changes.
 * Stored in VS Code's workspace storage — never inside the repository.
 */
export class WorkspaceMapService implements vscode.Disposable {
  private saved: SavedMap | null = null;
  /** The run in progress; `foreground` is true for a user-started (visible) analysis. */
  private running: Promise<void> | null = null;
  private foreground = false;
  private watcher: vscode.FileSystemWatcher | null = null;
  private dirtyTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBackground = 0;
  private disposed = false;
  readonly ready: Promise<void>;

  constructor(
    private readonly dir: string,
    private readonly root: string,
    private readonly rootName: string,
    private readonly gateway: GatewayClient,
    private readonly post: (msg: ToWebview) => void,
    private readonly autoRefresh: () => boolean,
  ) {
    this.ready = this.load();
    registerExtraTool("workspace_map", (args) => this.tool(args));
  }

  private get jsonPath() { return path.join(this.dir, "map.json"); }
  get markdownPath() { return path.join(this.dir, "workspace-map.md"); }

  private async load() {
    try {
      const data = JSON.parse(await fsp.readFile(this.jsonPath, "utf8")) as SavedMap;
      if (data?.version === 1 && data.facts) this.saved = data;
    } catch { /* no map yet */ }
    if (this.saved) this.startWatching();
  }

  dispose() {
    this.disposed = true;
    this.watcher?.dispose();
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
  }

  get hasMap() { return !!this.saved; }
  get isMapping() { return !!this.running && this.foreground; }

  view(): MapStateView {
    return this.isMapping ? { status: "mapping" } : this.savedView();
  }

  /** The saved map's state, ignoring a run in progress (used when that run reports its result). */
  private savedView(): MapStateView {
    if (!this.saved) return { status: "none" };
    return { status: "ready", summary: summarize(this.saved.facts, this.saved.narrative, this.saved.createdAt, this.saved.updatedAt) };
  }

  markdown(): string {
    return this.saved ? renderMap(this.saved.facts, this.saved.narrative, this.rootName) : "";
  }

  /** Compact map for the system prompt (empty without a map). */
  promptSection(): string {
    if (!this.saved) return "";
    const when = localDate(new Date(this.saved.updatedAt));
    return `# Workspace map (saved ${when}; call workspace_map for the full map or one section)\n${compactMap(this.saved.facts, this.saved.narrative)}`;
  }

  /** Analyze (or re-analyze) with visible progress. */
  analyze(): Promise<void> {
    if (this.running && this.foreground) return this.running;
    if (this.dirtyTimer) { clearTimeout(this.dirtyTimer); this.dirtyTimer = null; }
    const before = this.running ?? Promise.resolve(); // let a quiet background refresh finish first
    return this.track(before.then(() => this.run(false)), true);
  }

  /** Remember the run in progress; only the latest run clears it. */
  private track(work: Promise<void>, foreground: boolean): Promise<void> {
    const run: Promise<void> = work.finally(() => {
      if (this.running === run) { this.running = null; this.foreground = false; }
    });
    this.running = run;
    this.foreground = foreground;
    return run;
  }

  private async run(background: boolean) {
    const previous = this.saved;
    try {
      const facts = await scanWorkspace(this.root, (phase) => {
        if (!background) this.post({ type: "mapProgress", phase, total: PHASES.length, label: PHASES[phase] });
      });
      if (this.disposed) return;
      if (background && previous && previous.facts.fingerprint === facts.fingerprint) return; // nothing structural changed
      if (!background) this.post({ type: "mapProgress", phase: 4, total: PHASES.length, label: PHASES[4] });
      let narrative = previous?.narrative ?? null;
      const structural = !previous || topLevel(previous.facts) !== topLevel(facts);
      if (!background || (structural && Date.now() - (narrative?.writtenAt || 0) > AI_GAP_MS)) {
        narrative = (await this.writeNarrative(facts)) ?? narrative;
      }
      const now = Date.now();
      this.saved = { version: 1, createdAt: previous?.createdAt ?? now, updatedAt: now, facts, narrative };
      await this.persist();
      // The project's rule for "done": its real build (or check) goes into .kairo/verify.txt the first
      // time the map is made. The user can edit it; Kairo must see it pass after code changes.
      if (readVerifyFile(this.root) === null) {
        const found = detectVerify(this.root);
        if (found.length) saveVerify(this.root, found, `Found by the workspace map on ${localDate(new Date(now))}. Edit it if your project checks changes another way.`);
      }
      this.startWatching();
      this.post({ type: "mapState", ...this.savedView(), background });
    } catch (err: any) {
      console.error("Kairo workspace map:", err);
      if (!background) this.post({ type: "mapState", ...this.savedView(), error: `Mapping failed: ${err?.message || err}` });
    }
  }

  /** The AI overview. Optional: the map is complete without it (facts only). */
  private async writeNarrative(facts: WorkspaceFacts): Promise<MapNarrative | null> {
    try {
      const res = await this.gateway.complete("HAIKU", narrativeMessages(facts, this.rootName), { signal: AbortSignal.timeout(60_000), maxTokens: 1400 });
      return parseNarrative(res.text, facts, res.model);
    } catch (err) {
      console.warn("Kairo workspace map: overview skipped:", err);
      return null;
    }
  }

  private async persist() {
    if (!this.saved) return;
    await fsp.mkdir(this.dir, { recursive: true });
    await fsp.writeFile(this.jsonPath, JSON.stringify(this.saved));
    await fsp.writeFile(this.markdownPath, this.markdown());
  }

  async forget() {
    this.saved = null;
    this.watcher?.dispose(); this.watcher = null;
    await fsp.rm(this.jsonPath, { force: true }).catch(() => undefined);
    await fsp.rm(this.markdownPath, { force: true }).catch(() => undefined);
    this.post({ type: "mapState", ...this.view() });
  }

  async exportMap() {
    if (!this.saved) { void vscode.window.showInformationMessage("There is no workspace map yet. Use “Analyze workspace” first."); return; }
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(this.root, "workspace-map.md")),
      filters: { Markdown: ["md"] },
      saveLabel: "Export workspace map",
    });
    if (!target) return;
    await vscode.workspace.fs.writeFile(target, Buffer.from(this.markdown(), "utf8"));
    this.post({ type: "toast", text: `Workspace map exported to ${path.basename(target.fsPath)}` });
  }

  async openMap() {
    if (!this.saved) return;
    await fsp.writeFile(this.markdownPath, this.markdown()).catch(() => undefined);
    const uri = vscode.Uri.file(this.markdownPath);
    try { await vscode.commands.executeCommand("markdown.showPreview", uri); }
    catch { await vscode.window.showTextDocument(uri, { preview: true }); }
  }

  /* ---------------- background refresh ---------------- */

  private startWatching() {
    if (this.watcher || this.disposed) return;
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.root, "**/*"));
    const onEvent = (kind: "create" | "change" | "delete") => (uri: vscode.Uri) => {
      const rel = path.relative(this.root, uri.fsPath).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..") || rel.split("/").some((p) => SKIP_DIRS.has(p) || (p.startsWith(".") && p !== ".github"))) return;
      // Creations/deletions can change the structure; edits only matter for manifests and code (routes, entry points).
      if (kind === "change" && !MANIFEST.test(rel) && !isCode(rel)) return;
      this.markDirty();
    };
    this.watcher.onDidCreate(onEvent("create"));
    this.watcher.onDidChange(onEvent("change"));
    this.watcher.onDidDelete(onEvent("delete"));
  }

  private markDirty() {
    if (!this.saved || !this.autoRefresh()) return;
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
    const wait = Math.max(QUIET_MS, this.lastBackground + MIN_GAP_MS - Date.now());
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = null;
      if (this.running || this.disposed) { this.markDirty(); return; }
      this.lastBackground = Date.now();
      void this.track(this.run(true), false);
    }, wait);
  }

  /* ---------------- AI tool ---------------- */

  private async tool(args: any): Promise<ToolResult> {
    await this.ready;
    if (!this.saved) {
      return { ok: true, output: "No workspace map has been created yet. The user can create one with “Analyze workspace” on the welcome card. Don't scan the whole workspace on your own unless the user asks — explore only what the task needs." };
    }
    const md = this.markdown();
    const section = typeof args?.section === "string" ? args.section : "";
    if (section) {
      const hit = mapSection(md, section);
      return hit ? { ok: true, output: hit } : { ok: false, output: `No section matching “${section}”. Sections: ${md.match(/^## .+$/gm)?.map((h) => h.slice(3)).join(", ")}` };
    }
    return { ok: true, output: md.length > 24_000 ? md.slice(0, 24_000) + "\n…(truncated — ask for one section)" : md };
  }
}

const topLevel = (f: WorkspaceFacts) => JSON.stringify([f.folders.filter((d) => !d.path.includes("/")).map((d) => d.path), f.packages.map((p) => p.dir), f.stack]);
