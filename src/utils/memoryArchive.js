import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../data');
const ARCHIVE_PATH = path.join(DATA_DIR, 'memory-archive.json');
const MAX_ENTRIES = 200;
const WORD = /[\p{L}\p{N}_$]+/gu;

let cachedArchive = null;
let cachedSignature = '';
let idIndex = new Map();
let termIndex = new Map();
let trigramIndex = new Map();

function signature() {
  try {
    const stat = fs.statSync(ARCHIVE_PATH);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch { return 'missing'; }
}

function searchableText(entry) {
  return `${entry.id || ''}\n${entry.kind || ''}\n${entry.key || ''}\n${JSON.stringify(entry.meta || {})}\n${entry.content || ''}`.toLowerCase();
}

function rebuildIndex(entries) {
  idIndex = new Map();
  termIndex = new Map();
  trigramIndex = new Map();
  entries.forEach((entry, index) => {
    if (entry?.id) idIndex.set(entry.id, index);
    const terms = new Set(searchableText(entry).match(WORD) || []);
    const trigrams = new Set();
    for (const term of terms) {
      let posting = termIndex.get(term);
      if (!posting) { posting = new Set(); termIndex.set(term, posting); }
      posting.add(index);
      const chars = [...term];
      for (let i = 0; i + 2 < chars.length; i++) trigrams.add(chars.slice(i, i + 3).join(''));
    }
    for (const gram of trigrams) {
      let posting = trigramIndex.get(gram);
      if (!posting) { posting = new Set(); trigramIndex.set(gram, posting); }
      posting.add(index);
    }
  });
}

function indexedCandidates(query) {
  const terms = [...new Set(query.match(WORD) || [])];
  if (!terms.length || terms.some((term) => [...term].length < 3)) return null;
  let result = null;
  for (const term of terms) {
    const chars = [...term];
    const grams = new Set();
    for (let i = 0; i + 2 < chars.length; i++) grams.add(chars.slice(i, i + 3).join(''));
    let matches = null;
    for (const gram of grams) {
      const posting = trigramIndex.get(gram);
      if (!posting) return [];
      matches = matches === null ? new Set(posting) : new Set([...matches].filter((index) => posting.has(index)));
      if (matches.size === 0) return [];
    }
    for (const index of termIndex.get(term) || []) matches.add(index);
    result = result === null ? matches : new Set([...result].filter((index) => matches.has(index)));
    if (result.size === 0) return [];
  }
  return [...(result || [])].sort((a, b) => a - b);
}

function loadArchive() {
  const currentSignature = signature();
  if (cachedArchive && currentSignature === cachedSignature) return cachedArchive;
  try {
    if (!fs.existsSync(ARCHIVE_PATH)) {
      cachedArchive = { entries: [] };
      cachedSignature = currentSignature;
      rebuildIndex(cachedArchive.entries);
      return cachedArchive;
    }
    const parsed = JSON.parse(fs.readFileSync(ARCHIVE_PATH, 'utf8'));
    cachedArchive = { entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
    cachedSignature = currentSignature;
    rebuildIndex(cachedArchive.entries);
    return cachedArchive;
  } catch {
    cachedArchive = { entries: [] };
    cachedSignature = currentSignature;
    rebuildIndex(cachedArchive.entries);
    return cachedArchive;
  }
}

function saveArchive(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (data.entries.length > MAX_ENTRIES) {
    data.entries = data.entries.slice(-MAX_ENTRIES);
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ARCHIVE_PATH, JSON.stringify(data, null, 2), 'utf8');
  cachedArchive = data;
  cachedSignature = signature();
  rebuildIndex(data.entries);
}

export function saveSnapshot({ kind, key = '', content, meta = {} }) {
  const archive = loadArchive();
  const contentStr = typeof content === 'string' ? content : JSON.stringify(content);
  const hash = crypto.createHash('sha1').update(`${kind}:${key}:${contentStr}`).digest('hex').slice(0, 6);
  const safeKey = String(key).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 28) || 'item';
  const id = `${kind}_${safeKey}_${hash}`;

  if (idIndex.has(id)) return id;

  archive.entries.push({
    id,
    kind,
    key,
    meta,
    content: contentStr,
    createdAt: new Date().toISOString()
  });

  // Keep a lightweight era summary alongside the full snapshots for older explorations.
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
    const index = idIndex.get(id);
    return index === undefined ? [] : [archive.entries[index]];
  }
  if (query) {
    const q = String(query).toLowerCase();
    const candidates = indexedCandidates(q) || archive.entries.map((_, index) => index);
    return candidates
      .map((index) => archive.entries[index])
      .filter((entry) => searchableText(entry).includes(q))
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
