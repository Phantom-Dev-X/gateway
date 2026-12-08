// Supabase for Claude Desktop: the project it uses (picked in the gateway dashboard), its change
// backups (data/supabase-backups/, git-ignored: they hold real rows) and the migration files it
// writes into the project folder you chose. Kairo keeps its own per-workspace choice and backups.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStore, writeStore, getConnection } from './store.js';
import { validRef } from './tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ID = /^chg_[a-z0-9_]{4,60}$/;
const MAX_UPLOAD = 35 * 1024 * 1024;
const MAX_FUNCTION_FILE = 2 * 1024 * 1024;

export function backupDir() {
  return process.env.KAIRO_SUPABASE_BACKUPS ? path.resolve(process.env.KAIRO_SUPABASE_BACKUPS) : path.resolve(here, '../../data/supabase-backups');
}

const err = (message, status = 400) => Object.assign(new Error(message), { status });

/** Claude Desktop's Supabase choice: { connectionId, project: { ref, name }, autoAllow, folder } or null. */
export function claudeSettings() {
  const c = readStore().claude;
  if (!c || typeof c !== 'object') return null;
  return {
    connectionId: typeof c.connectionId === 'string' ? c.connectionId : '',
    project: c.project && validRef(c.project.ref) ? { ref: c.project.ref, name: String(c.project.name || c.project.ref) } : null,
    autoAllow: c.autoAllow === true,
    folder: typeof c.folder === 'string' ? c.folder : '',
  };
}

/** Save the dashboard's choice. Each field is optional; a new sign-in clears the project. */
export function saveClaudeSettings(patch = {}) {
  const data = readStore();
  const cur = data.claude && typeof data.claude === 'object' ? { ...data.claude } : {};
  if (patch.connectionId !== undefined) {
    const id = String(patch.connectionId || '');
    if (id && !getConnection(id)) throw err('Unknown Supabase sign-in. Sign in again.', 404);
    if (id !== cur.connectionId) delete cur.project;
    cur.connectionId = id;
  }
  if (patch.project !== undefined) {
    if (patch.project === null || patch.project === '') delete cur.project;
    else {
      if (!validRef(patch.project?.ref)) throw err('That is not a Supabase project reference.');
      if (!cur.connectionId) throw err('Pick a sign-in first.');
      cur.project = { ref: patch.project.ref, name: String(patch.project.name || patch.project.ref).slice(0, 120) };
    }
  }
  if (patch.autoAllow !== undefined) cur.autoAllow = patch.autoAllow === true;
  if (patch.folder !== undefined) {
    const folder = String(patch.folder || '').trim();
    if (folder) {
      if (!path.isAbsolute(folder)) throw err('Use the full path of the project folder, e.g. C:\\Users\\you\\Desktop\\my-app.');
      let st; try { st = fs.statSync(folder); } catch { throw err(`Folder not found: ${folder}`); }
      if (!st.isDirectory()) throw err(`${folder} is not a folder.`);
      cur.folder = path.resolve(folder);
    } else delete cur.folder;
  }
  data.claude = cur;
  writeStore(data);
  return claudeSettings();
}

/** The choice a call needs; throws a plain message when Claude Desktop is not set up yet. */
export function requireClaudeProject() {
  const s = claudeSettings();
  if (!s?.connectionId || !getConnection(s.connectionId)) throw err('Supabase is not set up for Claude Desktop yet. Open the gateway dashboard (http://localhost:4000) → Connect Clients → Supabase for Claude Desktop, sign in and pick a project.', 409);
  if (!s.project) throw err('No Supabase project is picked for Claude Desktop. Pick one in the gateway dashboard → Connect Clients → Supabase for Claude Desktop.', 409);
  return s;
}

/* ---------------- files from the project folder (uploads, Edge Function deploys) ---------------- */

/** A path inside the chosen project folder (relative to it, or absolute inside it). */
export function resolveInFolder(p, folder) {
  if (!folder) throw err('Files can only come from the project folder set in the gateway dashboard (Supabase for Claude Desktop → Project folder), and none is set.');
  const raw = String(p || '').trim();
  if (!raw) throw err('Missing file path.');
  const abs = path.resolve(folder, raw);
  const rel = path.relative(folder, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw err(`${raw} is outside the project folder (${folder}); only files inside it can be sent to Supabase.`);
  return abs;
}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf', '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.html': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'application/typescript', '.xml': 'application/xml', '.zip': 'application/zip', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.sql': 'application/sql', '.yaml': 'application/yaml', '.yml': 'application/yaml',
};

/** Storage upload "file" and Edge Function deploy "files" → their contents (like Kairo does for workspace files). */
export function expandFiles(tool, args, folder) {
  const out = { ...args };
  try {
    if (tool === 'supabase_storage' && out.action === 'upload' && typeof out.file === 'string' && out.file.trim()) {
      const abs = resolveInFolder(out.file, folder);
      const st = fs.statSync(abs);
      if (!st.isFile()) throw err(`${out.file} is not a file.`);
      if (st.size > MAX_UPLOAD) throw err(`${out.file} is ${(st.size / 1048576).toFixed(1)} MB; uploads through the gateway are limited to 35 MB (upload bigger files in the Supabase dashboard).`);
      out.content_base64 = fs.readFileSync(abs).toString('base64');
      if (!out.content_type) out.content_type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
      if (!out.path) out.path = path.basename(abs);
      delete out.file; delete out.content;
    }
    if (tool === 'supabase_edge_function' && out.action === 'deploy') {
      const files = Array.isArray(out.files) ? out.files : [];
      if (!files.length) throw err(`Deploying needs "files": the function's files in the project folder, e.g. ["supabase/functions/${out.slug || 'my-function'}/index.ts"].`);
      const prefix = `supabase/functions/${out.slug}/`;
      out.file_contents = files.map((f) => {
        const relRaw = String(f).replace(/\\/g, '/').replace(/^\.\//, '');
        const abs = resolveInFolder(relRaw, folder);
        if (fs.statSync(abs).size > MAX_FUNCTION_FILE) throw err(`${relRaw} is larger than 2 MB.`);
        const rel = path.relative(folder, abs).replace(/\\/g, '/');
        return { name: rel.startsWith(prefix) ? rel.slice(prefix.length) : path.basename(rel), content: fs.readFileSync(abs, 'utf8') };
      });
      delete out.files;
    }
  } catch (e) {
    if (e?.code === 'ENOENT') throw err(`File not found: ${String(e.path || '').split(/[\\/]/).slice(-3).join('/') || 'check the path'}.`);
    throw e.status ? e : err(String(e?.message || e));
  }
  return out;
}

/* ---------------- change backups (the same format Kairo keeps per workspace) ---------------- */

function readIndex(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    return { v: 1, changes: Array.isArray(data.changes) ? data.changes : [], undone: data.undone && typeof data.undone === 'object' ? data.undone : {} };
  } catch { return { v: 1, changes: [], undone: {} }; }
}
function writeIndex(dir, index) {
  const tmp = path.join(dir, `index.json.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(index, null, 1), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, 'index.json'));
}

/** supabase/migrations/<version>_<name>.sql in the project folder, like the Supabase CLI (never overwrites). */
function writeMigration(rec, folder) {
  const m = rec.migration;
  if (!folder || !m || !/^\d{14,20}$/.test(String(m.version)) || !/^[a-z0-9_]{1,80}$/.test(String(m.name)) || typeof m.sql !== 'string') return undefined;
  const rel = `supabase/migrations/${m.version}_${m.name}.sql`;
  const abs = path.join(folder, ...rel.split('/'));
  try {
    if (fs.existsSync(abs)) return rel;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const head = `-- ${String(rec.title || m.name).replace(/[\r\n]+/g, ' ')}\n-- Applied by Claude Desktop (through the gateway) to project ${rec.project} on ${rec.at} (already recorded in the project's migration history).\n\n`;
    fs.writeFileSync(abs, `${head}${m.sql.trim()}\n`, 'utf8');
    return rel;
  } catch { return undefined; }
}

/** Save a change's signed backup ({ record, sig, lines }). Returns its list entry. */
export function saveChange(change, folder) {
  const rec = change?.record;
  if (!rec || !ID.test(String(rec.id)) || typeof change.sig !== 'string') return null;
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = String(rec.at || new Date().toISOString()).replace(/[^0-9TZ]/g, '').slice(0, 16);
  const file = `${stamp}_${rec.id}.json`;
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ record: rec, sig: change.sig }), { encoding: 'utf8', mode: 0o600 });
  const migrationFile = writeMigration(rec, folder);
  const entry = {
    id: rec.id, at: String(rec.at || ''), project: String(rec.project || ''), title: String(rec.title || rec.tool || 'Change'), tool: String(rec.tool || ''),
    lines: Array.isArray(change.lines) ? change.lines.map(String).slice(0, 40) : [], notes: Array.isArray(rec.notes) ? rec.notes.map(String).slice(0, 20) : [],
    undoable: rec.undoable === true, ...(rec.undoOf ? { undoOf: String(rec.undoOf) } : {}), ...(migrationFile ? { migrationFile } : {}), file,
  };
  const index = readIndex(dir);
  index.changes.push(entry);
  writeIndex(dir, index);
  const { file: _f, project: _p, ...pub } = entry;
  return pub;
}

/** A project's changes, newest first. */
export function listChanges(project, limit = 50) {
  const index = readIndex(backupDir());
  return index.changes.filter((c) => c.project === project).slice(-limit).reverse()
    .map(({ project: _p, file: _f, ...c }) => ({ ...c, ...(index.undone[c.id] ? { undoneBy: index.undone[c.id] } : {}) }));
}

export function loadChange(id) {
  if (!ID.test(String(id))) return null;
  const dir = backupDir();
  const entry = readIndex(dir).changes.find((c) => c.id === id);
  if (!entry || path.basename(entry.file) !== entry.file) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, entry.file), 'utf8'));
    return { record: data.record, sig: data.sig, title: entry.title, project: entry.project, undoneBy: readIndex(dir).undone[id] };
  } catch { return null; }
}

export function markUndone(id, undoId) {
  const dir = backupDir();
  const index = readIndex(dir);
  index.undone[id] = undoId;
  // Undoing an undo brings the original change back: it can be undone again.
  for (const [orig, by] of Object.entries(index.undone)) if (by === id) delete index.undone[orig];
  writeIndex(dir, index);
}
