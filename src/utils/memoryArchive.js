import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../data');
const ARCHIVE_PATH = path.join(DATA_DIR, 'memory-archive.json');
const MAX_ENTRIES = 200;

function loadArchive() {
  try {
    if (!fs.existsSync(ARCHIVE_PATH)) return { entries: [] };
    const parsed = JSON.parse(fs.readFileSync(ARCHIVE_PATH, 'utf8'));
    return { entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
  } catch {
    return { entries: [] };
  }
}

function saveArchive(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (data.entries.length > MAX_ENTRIES) {
    data.entries = data.entries.slice(-MAX_ENTRIES);
  }
  fs.writeFileSync(ARCHIVE_PATH, JSON.stringify(data, null, 2), 'utf8');
}

export function saveSnapshot({ kind, key = '', content, meta = {} }) {
  const archive = loadArchive();
  const contentStr = typeof content === 'string' ? content : JSON.stringify(content);
  const hash = crypto.createHash('sha1').update(`${kind}:${key}:${contentStr}`).digest('hex').slice(0, 6);
  const safeKey = String(key).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 28) || 'item';
  const id = `${kind}_${safeKey}_${hash}`;

  const existing = archive.entries.find((e) => e.id === id);
  if (existing) return id;

  archive.entries.push({
    id,
    kind,
    key,
    meta,
    content: contentStr,
    createdAt: new Date().toISOString()
  });

  // 2nd-level B-Tree compaction: group 5 ungrouped 'mem' chunks into an 'era' node
  const ungroupedMems = archive.entries.filter((e) => e.kind === 'mem' && !e.meta?.eraId);
  if (ungroupedMems.length >= 5) {
    const batch = ungroupedMems.slice(0, 5);
    const eraId = `era_${crypto.randomBytes(3).toString('hex')}`;
    const files = new Set();
    const commands = new Set();
    const goals = [];

    for (const m of batch) {
      m.meta = { ...(m.meta || {}), eraId };
      for (const f of m.meta.files || []) files.add(f);
      for (const c of m.meta.commands || []) commands.add(c);
      if (m.meta.goal) goals.push(m.meta.goal);
    }

    archive.entries.push({
      id: eraId,
      kind: 'era',
      key: `${batch[0].id}..${batch[batch.length - 1].id}`,
      meta: {
        chunkIds: batch.map((b) => b.id),
        files: Array.from(files),
        commands: Array.from(commands),
        goals
      },
      content: `Era covering ${batch.map((b) => b.id).join(', ')} | Goals: ${goals.join(' ; ')}`,
      createdAt: new Date().toISOString()
    });
  }

  saveArchive(archive);
  return id;
}

export function recallMemory({ id, query } = {}) {
  const archive = loadArchive();
  if (id) {
    const found = archive.entries.find((e) => e.id === id);
    return found ? [found] : [];
  }
  if (query) {
    const q = String(query).toLowerCase();
    return archive.entries
      .filter((e) =>
        e.id.toLowerCase().includes(q) ||
        String(e.key || '').toLowerCase().includes(q) ||
        JSON.stringify(e.meta || {}).toLowerCase().includes(q) ||
        String(e.content || '').toLowerCase().includes(q)
      )
      .slice(-5);
  }
  return archive.entries.slice(-10).map((e) => ({
    id: e.id,
    kind: e.kind,
    key: e.key,
    meta: e.meta,
    createdAt: e.createdAt
  }));
}

export function getArchiveStats() {
  const archive = loadArchive();
  return { totalEntries: archive.entries.length };
}
