import * as fs from "fs";
import * as path from "path";
import type { SupabaseChange, SupabaseChangeView } from "../shared/protocol";

/** Where Kairo keeps the backups of Supabase changes, inside the workspace (never committed). */
export const BACKUP_DIR = ".kairo/db-backups";
export const MIGRATIONS_DIR = "supabase/migrations";
const INDEX = "index.json";
const ID = /^chg_[a-z0-9_]{4,60}$/;

interface IndexEntry extends SupabaseChangeView { project: string; file: string }
interface IndexFile { v: 1; changes: IndexEntry[]; undone: Record<string, string> }

/**
 * The workspace's record of Supabase changes: one backup file per change (rows, old definitions,
 * old settings, signed by the gateway), an index for the changes list, and a migration file in
 * supabase/migrations for every schema change (the same history the project records).
 */
export class SupabaseChanges {
  constructor(private readonly root: () => string | undefined) {}

  private dir(): string | undefined { const r = this.root(); return r ? path.join(r, BACKUP_DIR) : undefined; }

  private async readIndex(dir: string): Promise<IndexFile> {
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(dir, INDEX), "utf8"));
      return { v: 1, changes: Array.isArray(data.changes) ? data.changes : [], undone: data.undone && typeof data.undone === "object" ? data.undone : {} };
    } catch { return { v: 1, changes: [], undone: {} }; }
  }

  private async writeIndex(dir: string, index: IndexFile) {
    const tmp = path.join(dir, `${INDEX}.${process.pid}.tmp`);
    await fs.promises.writeFile(tmp, JSON.stringify(index, null, 1), "utf8");
    await fs.promises.rename(tmp, path.join(dir, INDEX));
  }

  private async ensureDir(dir: string) {
    await fs.promises.mkdir(dir, { recursive: true });
    // Backups hold real rows from the database: keep them out of git.
    const ignore = path.join(dir, ".gitignore");
    if (!fs.existsSync(ignore)) await fs.promises.writeFile(ignore, "# Kairo's Supabase backups (real rows from your database): never commit them.\n*\n", "utf8");
  }

  /** Save a change's backup (and its migration file). Returns the workspace-relative paths written. */
  async save(change: SupabaseChange): Promise<{ file: string; migrationFile?: string } | null> {
    const rec = change?.record;
    const dir = this.dir();
    if (!dir || !rec || !ID.test(String(rec.id)) || typeof change.sig !== "string") return null;
    await this.ensureDir(dir);
    const stamp = String(rec.at || new Date().toISOString()).replace(/[^0-9TZ]/g, "").slice(0, 16);
    const file = `${stamp}_${rec.id}.json`;
    await fs.promises.writeFile(path.join(dir, file), JSON.stringify({ record: rec, sig: change.sig }), "utf8");
    const migrationFile = await this.writeMigration(rec);
    const index = await this.readIndex(dir);
    index.changes.push({
      id: rec.id, at: String(rec.at || ""), project: String(rec.project || ""), title: String(rec.title || rec.tool || "Change"), tool: String(rec.tool || ""),
      lines: Array.isArray(change.lines) ? change.lines.map(String).slice(0, 40) : [], notes: Array.isArray(rec.notes) ? rec.notes.map(String).slice(0, 20) : [],
      undoable: rec.undoable === true, ...(rec.undoOf ? { undoOf: String(rec.undoOf) } : {}), ...(migrationFile ? { migrationFile } : {}), file,
    });
    await this.writeIndex(dir, index);
    return { file: `${BACKUP_DIR}/${file}`, ...(migrationFile ? { migrationFile } : {}) };
  }

  /** supabase/migrations/<version>_<name>.sql, like the Supabase CLI (never overwrites a file). */
  private async writeMigration(rec: any): Promise<string | undefined> {
    const m = rec.migration;
    const root = this.root();
    if (!root || !m || !/^\d{14,20}$/.test(String(m.version)) || !/^[a-z0-9_]{1,80}$/.test(String(m.name)) || typeof m.sql !== "string") return undefined;
    const rel = `${MIGRATIONS_DIR}/${m.version}_${m.name}.sql`;
    const abs = path.join(root, rel);
    if (fs.existsSync(abs)) return rel;
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    const head = `-- ${String(rec.title || m.name).replace(/[\r\n]+/g, " ")}\n-- Applied by Kairo to project ${rec.project} on ${rec.at} (already recorded in the project's migration history).\n\n`;
    await fs.promises.writeFile(abs, `${head}${m.sql.trim()}\n`, "utf8");
    return rel;
  }

  /** This project's changes, newest first. */
  async list(project: string, limit = 50): Promise<SupabaseChangeView[]> {
    const dir = this.dir();
    if (!dir) return [];
    const index = await this.readIndex(dir);
    return index.changes.filter((c) => c.project === project).slice(-limit).reverse()
      .map(({ project: _p, file: _f, ...c }) => ({ ...c, ...(index.undone[c.id] ? { undoneBy: index.undone[c.id] } : {}) }));
  }

  /** The signed backup of one change. */
  async load(id: string): Promise<(SupabaseChange & { title: string }) | null> {
    const dir = this.dir();
    if (!dir || !ID.test(id)) return null;
    const entry = (await this.readIndex(dir)).changes.find((c) => c.id === id);
    if (!entry || path.basename(entry.file) !== entry.file) return null;
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(dir, entry.file), "utf8"));
      return { record: data.record, sig: data.sig, title: entry.title };
    } catch { return null; }
  }

  async markUndone(id: string, undoId: string) {
    const dir = this.dir();
    if (!dir) return;
    const index = await this.readIndex(dir);
    index.undone[id] = undoId;
    // Undoing an undo brings the original change back: it can be undone again.
    for (const [orig, by] of Object.entries(index.undone)) if (by === id) delete index.undone[orig];
    await this.writeIndex(dir, index);
  }
}
