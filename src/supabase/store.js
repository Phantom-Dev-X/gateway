// Supabase connections (browser sign-ins and access tokens), kept in data/supabase.json.
// The file holds secrets: it is git-ignored, written owner-only, and nothing here returns a secret
// to a caller (publicConnection strips them).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export function storePath() {
  return process.env.KAIRO_SUPABASE_STORE ? path.resolve(process.env.KAIRO_SUPABASE_STORE) : path.resolve(here, '../../data/supabase.json');
}

function empty() { return { connections: [], clients: {} }; }

export function readStore() {
  try {
    const raw = fs.readFileSync(storePath(), 'utf8');
    const data = JSON.parse(raw);
    return { ...empty(), ...data, connections: Array.isArray(data.connections) ? data.connections : [], clients: data.clients && typeof data.clients === 'object' ? data.clients : {} };
  } catch { return empty(); }
}

export function writeStore(data) {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function newId(prefix = 'sb') { return `${prefix}_${crypto.randomBytes(6).toString('hex')}`; }

export function getConnection(id) {
  return readStore().connections.find((c) => c.id === id) || null;
}

export function saveConnection(conn) {
  const data = readStore();
  const i = data.connections.findIndex((c) => c.id === conn.id);
  if (i >= 0) data.connections[i] = conn; else data.connections.push(conn);
  writeStore(data);
  return conn;
}

export function removeConnection(id) {
  const data = readStore();
  const before = data.connections.length;
  data.connections = data.connections.filter((c) => c.id !== id);
  if (data.claude?.connectionId === id) delete data.claude;
  writeStore(data);
  return data.connections.length < before;
}

/** What callers may see about a connection: never a token. */
export function publicConnection(c) {
  return {
    id: c.id,
    kind: c.kind,
    label: c.label,
    createdAt: c.createdAt,
    ...(c.kind === 'oauth' ? { expiresAt: c.expiresAt || null, needsSignIn: !c.refreshToken && !!c.expiresAt && c.expiresAt < Date.now() } : {})
  };
}

export function listConnections() { return readStore().connections.map(publicConnection); }

/** Key that signs Kairo's change backups, so an undo only ever runs a backup this gateway made. */
export function signingKey() {
  const data = readStore();
  if (typeof data.signingKey === 'string' && data.signingKey.length >= 32) return data.signingKey;
  data.signingKey = crypto.randomBytes(32).toString('hex');
  writeStore(data);
  return data.signingKey;
}
