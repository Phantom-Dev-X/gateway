import * as vscode from "vscode";
import type { GatewayClient } from "../gateway/client";
import type { SupabaseChange, SupabaseChangeView, SupabaseConnectionView, SupabaseProjectView, SupabaseStateView, SupabaseUndoView, ToWebview } from "../shared/protocol";
import { SupabaseChanges, BACKUP_DIR } from "./supabaseChanges";

/** Saved per workspace (VS Code workspace storage): which sign-in and project this workspace uses. */
interface Saved { connectionId?: string; project?: { ref: string; name: string }; autoAllow?: Record<string, boolean> }
const KEY = "kairo.supabase.v1";

/** What the agent needs to run Supabase tools in this workspace. */
export interface SupabaseChoice { connectionId: string; project: { ref: string; name: string }; autoAllow: boolean }

const LOGIN_POLL_MS = 2000;
const LOGIN_WAIT_MS = 10 * 60 * 1000;

/**
 * Settings → Supabase: sign in (browser or access token, kept by the gateway), pick the project
 * for this workspace, test it, and the per-project "run changes without asking" switch.
 */
export class SupabaseSettings {
  private connections: SupabaseConnectionView[] = [];
  private projects?: SupabaseProjectView[];
  private available = false;
  private busy?: SupabaseStateView["busy"];
  private message?: { ok: boolean; text: string };
  private loginTimer?: ReturnType<typeof setInterval>;
  private changes?: SupabaseChangeView[];
  private undo?: SupabaseUndoView;
  readonly store: SupabaseChanges;

  constructor(
    private readonly gateway: GatewayClient,
    private readonly memento: vscode.Memento,
    private readonly post: (m: ToWebview) => void,
    root: () => string | undefined = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  ) {
    this.store = new SupabaseChanges(root);
  }

  private get saved(): Saved { return this.memento.get<Saved>(KEY) || {}; }
  private async save(next: Saved) { await this.memento.update(KEY, next); }

  /** This workspace's Supabase project, or null when none is chosen. */
  choice(): SupabaseChoice | null {
    const s = this.saved;
    if (!s.connectionId || !s.project?.ref) return null;
    return { connectionId: s.connectionId, project: s.project, autoAllow: !!s.autoAllow?.[s.project.ref] };
  }

  async setAutoAllow(on: boolean) {
    const s = this.saved;
    if (!s.project?.ref) return;
    await this.save({ ...s, autoAllow: { ...(s.autoAllow || {}), [s.project.ref]: on } });
    this.emit();
  }

  view(): SupabaseStateView {
    const s = this.saved;
    return {
      available: this.available,
      connections: this.connections,
      connectionId: s.connectionId,
      project: s.project,
      projects: this.projects,
      autoAllow: !!(s.project?.ref && s.autoAllow?.[s.project.ref]),
      busy: this.busy,
      message: this.message,
      ...(this.changes ? { changes: this.changes } : {}),
      ...(this.undo ? { undo: this.undo } : {}),
    };
  }

  /** Save a change's backup (called by the agent after every change). Returns a note for the model. */
  async saveChange(change: SupabaseChange): Promise<string> {
    const saved = await this.store.save(change);
    await this.loadChanges();
    this.emit();
    if (!saved) return "";
    return saved.migrationFile ? `Migration file: ${saved.migrationFile}` : "";
  }

  private async loadChanges() {
    const ref = this.saved.project?.ref;
    try { this.changes = ref ? await this.store.list(ref) : undefined; } catch { this.changes = undefined; }
  }

  /** Show what undoing a change would do, and anything changed since. */
  private async undoPreview(id: string) {
    const c = this.choice();
    const saved = await this.store.load(id);
    if (!c || !saved) { this.say(false, saved ? "Pick this workspace's project first." : "That backup file is missing from .kairo/db-backups."); return; }
    this.undo = { id, title: saved.title, steps: [], conflicts: [], notes: [], busy: "preview" };
    this.emit();
    try {
      const r = await this.gateway.supabase<{ steps: { label: string }[]; conflicts: string[]; notes: string[] }>("POST", "/undo", { preview: true, connection: c.connectionId, project: c.project.ref, record: saved.record, sig: saved.sig }, { timeoutMs: 120000 });
      this.undo = { id, title: saved.title, steps: (r.steps || []).map((x) => String(x.label)), conflicts: (r.conflicts || []).map(String), notes: (r.notes || []).map(String) };
    } catch (err: any) {
      this.undo = { id, title: saved.title, steps: [], conflicts: [], notes: [], error: String(err?.message || err) };
    }
  }

  /** Undo a change. force: overwrite later edits ("Undo anyway"). */
  private async undoConfirm(id: string, force: boolean) {
    const c = this.choice();
    const saved = await this.store.load(id);
    if (!c || !saved) { this.undo = undefined; this.say(false, "That backup file is missing from .kairo/db-backups."); return; }
    const box = this.undo?.id === id ? this.undo : { id, title: saved.title, steps: [], conflicts: [], notes: [] };
    this.undo = { ...box, busy: "undo", error: undefined };
    this.emit();
    try {
      const r = await this.gateway.supabase<{ output: string; change?: SupabaseChange }>("POST", "/undo", { connection: c.connectionId, project: c.project.ref, record: saved.record, sig: saved.sig, force }, { timeoutMs: 200000 });
      if (r.change) {
        await this.store.save(r.change);
        await this.store.markUndone(id, String(r.change.record?.id || "undo"));
      }
      this.undo = undefined;
      this.say(true, `Undone: ${saved.title}.`);
      await this.loadChanges();
    } catch (err: any) {
      const text = String(err?.message || err);
      this.undo = { ...box, busy: undefined, error: text, canForce: /Undo anyway/.test(text) };
    }
  }

  private emit() { this.post({ type: "supabaseState", state: this.view() }); }
  private say(ok: boolean, text: string) { this.message = { ok, text }; }

  /** Reload the sign-ins from the gateway. */
  async refresh(): Promise<SupabaseConnectionView[]> {
    try {
      const r = await this.gateway.supabase<{ connections: SupabaseConnectionView[] }>("GET", "/status", undefined, { timeoutMs: 5000 });
      this.connections = Array.isArray(r.connections) ? r.connections : [];
      this.available = true;
      const s = this.saved;
      if (s.connectionId && !this.connections.some((c) => c.id === s.connectionId)) {
        this.say(false, "The sign-in this workspace used was removed. Sign in again or pick another one.");
      }
    } catch (err: any) {
      this.available = false;
      this.say(false, String(err?.message || err));
    }
    this.emit();
    return this.connections;
  }

  async handle(msg: { action: string; value?: string; label?: string; on?: boolean }) {
    this.message = undefined;
    switch (msg.action) {
      case "refresh": await this.loadChanges(); await this.refresh(); if (this.saved.connectionId && !this.projects) await this.loadProjects(true); break;
      case "login": await this.login(); break;
      case "cancelLogin": this.stopLogin(); this.say(true, "Sign-in cancelled."); this.emit(); break;
      case "addToken": await this.addToken(String(msg.value || ""), msg.label); break;
      case "removeConnection": await this.removeConnection(String(msg.value || "")); break;
      case "selectConnection": await this.selectConnection(String(msg.value || "")); break;
      case "loadProjects": await this.loadProjects(); break;
      case "selectProject": await this.selectProject(String(msg.value || "")); break;
      case "test": await this.test(); break;
      case "setAutoAllow": await this.setAutoAllow(msg.on === true); break;
      case "undoPreview": await this.undoPreview(String(msg.value || "")); this.emit(); break;
      case "undoConfirm": await this.undoConfirm(String(msg.value || ""), msg.on === true); this.emit(); break;
      case "undoCancel": this.undo = undefined; this.emit(); break;
      case "openBackups": {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (root) await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.joinPath(root, BACKUP_DIR));
        break;
      }
    }
  }

  private async login() {
    this.stopLogin();
    try {
      const before = new Set((await this.refresh()).map((c) => c.id));
      if (!this.available) return;
      const { url } = await this.gateway.supabase<{ url: string }>("POST", "/login");
      const opened = await vscode.env.openExternal(vscode.Uri.parse(url));
      if (!opened) {
        await vscode.env.clipboard.writeText(url);
        this.say(true, "The browser did not open, so the sign-in link was copied: paste it into your browser.");
      }
      this.busy = "login";
      this.emit();
      const started = Date.now();
      this.loginTimer = setInterval(async () => {
        if (Date.now() - started > LOGIN_WAIT_MS) { this.stopLogin(); this.say(false, "The sign-in timed out. Press Sign in to try again."); this.emit(); return; }
        try {
          const r = await this.gateway.supabase<{ connections: SupabaseConnectionView[] }>("GET", "/status", undefined, { timeoutMs: 4000 });
          const added = (r.connections || []).find((c) => !before.has(c.id));
          if (!added) return;
          this.stopLogin();
          this.connections = r.connections;
          await this.useConnection(added.id, `Signed in (${added.label}). Now pick the project for this workspace.`);
        } catch { /* keep waiting */ }
      }, LOGIN_POLL_MS);
    } catch (err: any) {
      this.busy = undefined;
      this.say(false, `Could not start the sign-in: ${err?.message || err}`);
      this.emit();
    }
  }

  private stopLogin() {
    if (this.loginTimer) clearInterval(this.loginTimer);
    this.loginTimer = undefined;
    if (this.busy === "login") this.busy = undefined;
  }

  private async addToken(token: string, label?: string) {
    if (!token.trim()) { this.say(false, "Paste the access token first."); this.emit(); return; }
    this.busy = "token"; this.emit();
    try {
      const r = await this.gateway.supabase<{ connection: SupabaseConnectionView }>("POST", "/token", { token: token.trim(), label: label || "Access token" });
      this.busy = undefined;
      await this.refresh();
      await this.useConnection(r.connection.id, "Token saved. Now pick the project for this workspace.");
    } catch (err: any) {
      this.busy = undefined;
      this.say(false, String(err?.message || err));
      this.emit();
    }
  }

  private async removeConnection(id: string) {
    if (!id) return;
    const label = this.connections.find((c) => c.id === id)?.label || "this sign-in";
    const ok = await vscode.window.showWarningMessage(`Remove ${label} from the gateway? Every workspace that uses it will need to sign in again.`, { modal: true }, "Remove");
    if (ok !== "Remove") return;
    try {
      await this.gateway.supabase("DELETE", `/connections/${encodeURIComponent(id)}`);
      const s = this.saved;
      if (s.connectionId === id) { await this.save({ autoAllow: s.autoAllow }); this.projects = undefined; }
      this.say(true, "Removed.");
    } catch (err: any) { this.say(false, String(err?.message || err)); }
    await this.refresh();
  }

  private async selectConnection(id: string) {
    const s = this.saved;
    if (!id) { await this.save({ autoAllow: s.autoAllow }); this.projects = undefined; this.emit(); return; }
    await this.useConnection(id);
  }

  /** Use a sign-in for this workspace and list its projects (the project is kept when it is still there). */
  private async useConnection(id: string, note?: string) {
    const s = this.saved;
    if (s.connectionId !== id) await this.save({ connectionId: id, autoAllow: s.autoAllow });
    if (note) this.say(true, note);
    await this.loadProjects(!!note);
  }

  private async loadProjects(keepMessage = false) {
    const id = this.saved.connectionId;
    if (!id) return;
    this.busy = "projects"; this.emit();
    try {
      const r = await this.gateway.supabase<{ projects: SupabaseProjectView[] }>("GET", `/projects?connection=${encodeURIComponent(id)}`);
      this.projects = r.projects || [];
      const s = this.saved;
      if (s.project && !this.projects.some((p) => p.ref === s.project!.ref)) {
        this.say(false, `The project "${s.project.name}" is not in this account. Pick another one.`);
        await this.save({ ...s, project: undefined });
      } else if (!this.projects.length) this.say(false, "This account has no projects yet. Create one at supabase.com, then press Reload.");
      else if (!keepMessage && !s.project) this.say(true, "Pick the project for this workspace.");
    } catch (err: any) {
      this.projects = undefined;
      this.say(false, String(err?.message || err));
    }
    this.busy = undefined;
    this.emit();
  }

  private async selectProject(ref: string) {
    const s = this.saved;
    const p = this.projects?.find((x) => x.ref === ref);
    await this.save({ ...s, project: p ? { ref: p.ref, name: p.name } : undefined });
    this.undo = undefined;
    await this.loadChanges();
    if (p) await this.test(); else this.emit();
  }

  /** Ask the project's database a tiny question to prove the whole chain works. */
  private async test() {
    const c = this.choice();
    if (!c) { this.say(false, "Pick a sign-in and a project first."); this.emit(); return; }
    this.busy = "test"; this.emit();
    const started = Date.now();
    try {
      const r = await this.gateway.supabase<{ output: string }>("POST", "/call", {
        connection: c.connectionId, project: c.project.ref, tool: "supabase_query",
        args: { sql: "select current_setting('server_version') as postgres, (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')) as public_tables" },
      }, { timeoutMs: 30000 });
      const pg = /"postgres":\s*"([^"]+)"/.exec(r.output)?.[1];
      const tables = /"public_tables":\s*"?(\d+)/.exec(r.output)?.[1];
      this.say(true, `Connected to "${c.project.name}"${pg ? ` (Postgres ${pg.split(" ")[0]}` : ""}${tables ? `, ${tables} table${tables === "1" ? "" : "s"} in public` : ""}${pg ? ")" : ""} in ${Date.now() - started} ms.`);
    } catch (err: any) {
      const text = String(err?.message || err);
      this.say(false, /paused|inactive|restoring|coming up/i.test(text) ? `${text} (Is the project paused? Restore it in the Supabase dashboard.)` : text);
    }
    this.busy = undefined;
    this.emit();
  }

  dispose() { this.stopLogin(); }
}
