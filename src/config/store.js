import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BUILTIN_PROVIDERS, DEFAULT_GROUPS, DEFAULT_VISION, REMOVED_FROM_OPUS_V7 } from './providers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const CONFIG_VERSION = 7;
/** Providers whose default main/backup pairs each schema version backfills into existing groups. */
const BACKFILL_BY_VERSION = { 2: ['kilo', 'cohere'], 3: ['nvidia'], 4: ['gonkarouter', 'gonkabroker'], 5: ['ollama', 'alibaba', 'vercel'], 6: ['groq'] };

const DEFAULT_COOLDOWN_MS = 60 * 1000;
const roundRobinCursor = new Map();

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(CONFIG_PATH)) {
    const initial = {
      schemaVersion: CONFIG_VERSION,
      keys: [],
      customProviders: [],
      groups: structuredClone(DEFAULT_GROUPS)
    };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const store = {
      schemaVersion: CONFIG_VERSION,
      keys: Array.isArray(parsed.keys) ? parsed.keys : [],
      customProviders: Array.isArray(parsed.customProviders) ? parsed.customProviders : [],
      groups: parsed.groups && parsed.groups.OPUS && parsed.groups.SONNET && parsed.groups.HAIKU
        ? parsed.groups
        : structuredClone(DEFAULT_GROUPS),
      ...(Array.isArray(parsed.vision) ? { vision: parsed.vision } : {})
    };
    const fromVersion = Number(parsed.schemaVersion) || 0;
    if (fromVersion < CONFIG_VERSION) {
      const backfill = Object.entries(BACKFILL_BY_VERSION)
        .filter(([version]) => Number(version) > fromVersion)
        .flatMap(([, providers]) => providers);
      const migrated = structuredClone(store.groups);
      for (const groupName of Object.keys(DEFAULT_GROUPS)) {
        const models = Array.isArray(migrated[groupName]) ? migrated[groupName] : [];
        migrated[groupName] = models;
        let legacyKiloIndex = models.findIndex((model) => model?.providerId === 'kilo' && model.modelId === 'kilo-code');
        if (legacyKiloIndex >= 0) {
          migrated[groupName] = models.filter((model) => !(model?.providerId === 'kilo' && model.modelId === 'kilo-code'));
        }
        for (const providerId of backfill) {
          const configured = migrated[groupName].filter((model) => model?.providerId === providerId);
          const configuredIds = new Set(configured.map((model) => model.modelId));
          const missing = DEFAULT_GROUPS[groupName].filter((model) => model.providerId === providerId && !configuredIds.has(model.modelId));
          if (!missing.length) continue;
          if (providerId === 'kilo' && legacyKiloIndex >= 0) {
            const insertion = Math.min(legacyKiloIndex, migrated[groupName].length);
            migrated[groupName].splice(insertion, 0, ...missing);
            legacyKiloIndex = -1;
          } else {
            migrated[groupName].push(...missing);
          }
        }
      }
      // Schema 7: the weak free models leave OPUS ("Optus").
      if (fromVersion < 7 && Array.isArray(migrated.OPUS)) {
        migrated.OPUS = migrated.OPUS.filter((model) => !REMOVED_FROM_OPUS_V7.some((r) => r.providerId === model?.providerId && r.modelId === model?.modelId));
      }
      store.groups = migrated;
      saveStore(store);
    }
    return store;
  } catch {
    const fallback = {
      schemaVersion: CONFIG_VERSION,
      keys: [],
      customProviders: [],
      groups: structuredClone(DEFAULT_GROUPS)
    };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(fallback, null, 2), 'utf8');
    return fallback;
  }
}

function saveStore(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...data, schemaVersion: CONFIG_VERSION }, null, 2), 'utf8');
}

export function maskApiKey(key = '') {
  const s = String(key);
  if (s.length <= 10) return '••••••••';
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

export function getAllProviders() {
  const store = ensureStore();
  const map = { ...BUILTIN_PROVIDERS };
  for (const cp of store.customProviders) {
    map[cp.id] = {
      id: cp.id,
      name: cp.name,
      baseUrl: cp.baseUrl,
      defaultModelId: cp.modelId,
      prefixes: [],
      autoDetected: false,
      adapter: 'openai',
      custom: true
    };
  }
  return map;
}

export function getProvider(providerId) {
  return getAllProviders()[providerId] || null;
}

export function listKeys() {
  const store = ensureStore();
  const now = Date.now();
  let changed = false;

  for (const k of store.keys) {
    if (k.status === 'Rate-Limited' && k.cooldownUntil && now >= k.cooldownUntil) {
      k.status = 'Active';
      k.cooldownUntil = null;
      k.lastError = null;
      changed = true;
    }
  }
  if (changed) saveStore(store);

  return store.keys.map((k) => ({
    id: k.id,
    providerId: k.providerId,
    label: k.label,
    accountId: k.accountId || null,
    maskedKey: maskApiKey(k.apiKey),
    enabled: k.enabled,
    status: k.status,
    cooldownUntil: k.cooldownUntil,
    lastError: k.lastError,
    createdAt: k.createdAt,
    updatedAt: k.updatedAt
  }));
}

export function getRawKeyById(keyId) {
  const store = ensureStore();
  return store.keys.find((k) => k.id === keyId) || null;
}

export function getActiveKeysForProvider(providerId) {
  const store = ensureStore();
  const now = Date.now();
  let changed = false;

  for (const k of store.keys) {
    if (k.status === 'Rate-Limited' && k.cooldownUntil && now >= k.cooldownUntil) {
      k.status = 'Active';
      k.cooldownUntil = null;
      k.lastError = null;
      changed = true;
    }
  }
  if (changed) saveStore(store);

  // Sibling providers that share the same credential pool (Mistral API keys work for both endpoints)
  const siblingMap = { mistral: 'codestral', codestral: 'mistral' };
  const siblingId = siblingMap[providerId];

  let active = store.keys.filter(
    (k) => k.providerId === providerId && k.enabled && k.status === 'Active'
  );

  if (siblingId) {
    const siblingKeys = store.keys.filter(
      (k) => k.providerId === siblingId && k.enabled && k.status === 'Active'
    );
    active = [...active, ...siblingKeys];
  }

  if (active.length <= 1) return active;

  // Round-robin rotation so multiple keys for the same provider share load evenly
  const cursorKey = providerId;
  const offset = (roundRobinCursor.get(cursorKey) || 0) % active.length;
  roundRobinCursor.set(cursorKey, offset + 1);
  return [...active.slice(offset), ...active.slice(0, offset)];
}

export function getActiveKeyForProvider(providerId) {
  return getActiveKeysForProvider(providerId)[0] || null;
}

export function addKey({ providerId, apiKey, label = '', accountId = '' }) {
  const store = ensureStore();
  const trimmedKey = String(apiKey || '').trim();
  if (!providerId || !trimmedKey) {
    throw new Error('providerId and apiKey are required');
  }
  const now = new Date().toISOString();
  const entry = {
    id: crypto.randomUUID(),
    providerId,
    label: label.trim() || `${getProvider(providerId)?.name || providerId} Key`,
    accountId: String(accountId || '').trim() || null,
    apiKey: trimmedKey,
    enabled: true,
    status: 'Active',
    cooldownUntil: null,
    lastError: null,
    createdAt: now,
    updatedAt: now
  };
  store.keys.push(entry);
  saveStore(store);
  return {
    ...entry,
    apiKey: undefined,
    maskedKey: maskApiKey(trimmedKey)
  };
}

export function updateKey(keyId, patch) {
  const store = ensureStore();
  const idx = store.keys.findIndex((k) => k.id === keyId);
  if (idx === -1) return null;

  const target = store.keys[idx];
  if (typeof patch.enabled === 'boolean') target.enabled = patch.enabled;
  if (typeof patch.label === 'string') target.label = patch.label.trim();
  if (patch.status) {
    target.status = patch.status;
    if (patch.status === 'Active') {
      target.cooldownUntil = null;
      target.lastError = null;
    }
  }
  target.updatedAt = new Date().toISOString();
  saveStore(store);
  return {
    ...target,
    apiKey: undefined,
    maskedKey: maskApiKey(target.apiKey)
  };
}

export function deleteKey(keyId) {
  const store = ensureStore();
  const before = store.keys.length;
  store.keys = store.keys.filter((k) => k.id !== keyId);
  if (store.keys.length === before) return false;
  saveStore(store);
  return true;
}

export function markKeyStatus(keyId, status, errorMsg = null, cooldownMs = DEFAULT_COOLDOWN_MS) {
  const store = ensureStore();
  const target = store.keys.find((k) => k.id === keyId);
  if (!target) return;
  target.status = status;
  target.lastError = errorMsg;
  target.cooldownUntil = status === 'Rate-Limited' ? Date.now() + cooldownMs : null;
  target.updatedAt = new Date().toISOString();
  saveStore(store);
}

export function listCustomProviders() {
  return ensureStore().customProviders;
}

export function addCustomProvider({ name, baseUrl, apiKey, modelId, targetGroup = '' }) {
  const store = ensureStore();
  const cleanName = String(name || '').trim();
  let cleanUrl = String(baseUrl || '').trim();
  const cleanModel = String(modelId || '').trim();
  const cleanKey = String(apiKey || '').trim();

  if (!cleanName || !cleanUrl || !cleanModel) {
    throw new Error('Name, Base URL, and Model ID are required.');
  }

  // Normalize base URL so users can paste either https://host/v1 or https://host/v1/chat/completions
  if (!cleanUrl.endsWith('/chat/completions')) {
    cleanUrl = cleanUrl.replace(/\/+$/, '') + '/chat/completions';
  }

  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom';
  const providerId = `custom-${slug}-${crypto.randomBytes(2).toString('hex')}`;
  const now = new Date().toISOString();

  const customProvider = {
    id: providerId,
    name: cleanName,
    baseUrl: cleanUrl,
    modelId: cleanModel,
    createdAt: now
  };
  store.customProviders.push(customProvider);

  let createdKey = null;
  if (cleanKey) {
    createdKey = {
      id: crypto.randomUUID(),
      providerId,
      label: `${cleanName} Key`,
      apiKey: cleanKey,
      enabled: true,
      status: 'Active',
      cooldownUntil: null,
      lastError: null,
      createdAt: now,
      updatedAt: now
    };
    store.keys.push(createdKey);
  }

  if (targetGroup && store.groups[targetGroup]) {
    store.groups[targetGroup].push({
      id: `${targetGroup.toLowerCase()}-${crypto.randomBytes(3).toString('hex')}`,
      providerId,
      modelId: cleanModel,
      displayName: `${cleanName} (${cleanModel})`,
      enabled: true
    });
  }

  saveStore(store);
  return {
    provider: customProvider,
    key: createdKey ? { ...createdKey, apiKey: undefined, maskedKey: maskApiKey(cleanKey) } : null
  };
}

export function deleteCustomProvider(providerId) {
  const store = ensureStore();
  const before = store.customProviders.length;
  store.customProviders = store.customProviders.filter((p) => p.id !== providerId);
  if (store.customProviders.length === before) return false;

  // Also clean up associated keys & group entries
  store.keys = store.keys.filter((k) => k.providerId !== providerId);
  for (const groupName of Object.keys(store.groups)) {
    store.groups[groupName] = store.groups[groupName].filter((m) => m.providerId !== providerId);
  }
  saveStore(store);
  return true;
}

export function getGroups() {
  return ensureStore().groups;
}

export function updateGroup(groupName, models) {
  const store = ensureStore();
  if (!store.groups[groupName]) {
    throw new Error(`Unknown group: ${groupName}`);
  }
  store.groups[groupName] = models;
  saveStore(store);
  return store.groups[groupName];
}

export function addModelToGroup(groupName, { providerId, modelId, displayName, contextWindow, maxInputTokens, maxOutputTokens }) {
  const store = ensureStore();
  if (!store.groups[groupName]) {
    throw new Error(`Unknown group: ${groupName}`);
  }
  const cleanModelId = String(modelId || '').trim();
  if (!providerId || !cleanModelId) throw new Error('providerId and modelId are required.');
  const limits = {};
  for (const [field, raw] of Object.entries({ contextWindow, maxInputTokens, maxOutputTokens })) {
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > 10_000_000) {
      throw new Error(`${field} must be a positive token count no greater than 10000000`);
    }
    limits[field] = value;
  }
  const entry = {
    id: `${groupName.toLowerCase()}-${crypto.randomBytes(3).toString('hex')}`,
    providerId,
    modelId: cleanModelId,
    displayName: String(displayName || cleanModelId).trim(),
    enabled: true,
    ...limits
  };
  store.groups[groupName].push(entry);
  saveStore(store);
  return entry;
}

const GROUP_NAMES = ['OPUS', 'SONNET', 'HAIKU'];
const sameModel = (a, b) => a?.providerId === b?.providerId && String(a?.modelId || '').trim().toLowerCase() === String(b?.modelId || '').trim().toLowerCase();

/** Remove one model (by its entry id) from a group for good. Returns the removed entry. */
export function removeModelFromGroup(groupName, entryId) {
  const store = ensureStore();
  const models = store.groups[groupName];
  if (!models) throw new Error(`Unknown group: ${groupName}`);
  const index = models.findIndex((m) => m?.id === entryId);
  if (index < 0) throw new Error('That model is not in this group (the list may be out of date: reload the page).');
  const [removed] = models.splice(index, 1);
  saveStore(store);
  return removed;
}

/**
 * Move one model from a group to another (it goes to the end of the target group, before its Groq
 * workers for a main model, keeping its settings). If the target already has the same model, the
 * entry is only removed from the source: no duplicates.
 */
export function moveModelToGroup(fromGroup, entryId, toGroup) {
  if (!GROUP_NAMES.includes(toGroup)) throw new Error(`Unknown group: ${toGroup}`);
  if (fromGroup === toGroup) throw new Error('The model is already in that group.');
  const store = ensureStore();
  const source = store.groups[fromGroup];
  if (!source) throw new Error(`Unknown group: ${fromGroup}`);
  const index = source.findIndex((m) => m?.id === entryId);
  if (index < 0) throw new Error('That model is not in this group (the list may be out of date: reload the page).');
  const entry = source[index];
  const target = Array.isArray(store.groups[toGroup]) ? store.groups[toGroup] : (store.groups[toGroup] = []);
  const duplicate = target.some((m) => sameModel(m, entry));
  source.splice(index, 1);
  let moved = null;
  if (!duplicate) {
    const ids = new Set(Object.values(store.groups).flat().map((m) => m?.id));
    let id = entry.id;
    if (!id || ids.has(id)) { do { id = `${toGroup.toLowerCase()}-${crypto.randomBytes(3).toString('hex')}`; } while (ids.has(id)); }
    moved = { ...entry, id };
    // Main models go before the group's Groq workers, so the list keeps its shape.
    const firstWorker = entry.providerId === 'groq' ? -1 : target.findIndex((m) => m?.providerId === 'groq');
    if (firstWorker >= 0) target.splice(firstWorker, 0, moved); else target.push(moved);
  }
  saveStore(store);
  return { moved, duplicate };
}

/** The image-reading chain (see DEFAULT_VISION); the defaults until the user edits it. */
export function getVision() {
  const store = ensureStore();
  return Array.isArray(store.vision) ? store.vision : structuredClone(DEFAULT_VISION);
}

export function updateVision(models) {
  if (!Array.isArray(models) || models.length > 40) throw new Error('models must be a list of at most 40 entries.');
  const clean = models.map((m, i) => {
    const providerId = String(m?.providerId || '').trim();
    const modelId = String(m?.modelId || '').trim();
    if (!providerId || !modelId || modelId.length > 200) throw new Error(`Entry ${i + 1} needs a providerId and a modelId.`);
    return {
      id: String(m.id || `vision-${crypto.randomBytes(3).toString('hex')}`).slice(0, 60),
      providerId,
      modelId,
      displayName: String(m.displayName || modelId).trim().slice(0, 120),
      enabled: m.enabled !== false
    };
  });
  const store = ensureStore();
  store.vision = clean;
  saveStore(store);
  return clean;
}

export function resetVisionToDefault() {
  const store = ensureStore();
  store.vision = structuredClone(DEFAULT_VISION);
  saveStore(store);
  return store.vision;
}

export function resetGroupsToDefault() {
  const store = ensureStore();
  store.groups = structuredClone(DEFAULT_GROUPS);
  saveStore(store);
  return store.groups;
}
