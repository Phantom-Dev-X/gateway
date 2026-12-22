import express from 'express';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProviderByPrefix, GROUP_DESCRIPTIONS } from '../config/providers.js';
import {
  addCustomProvider,
  addKey,
  addModelToGroup,
  deleteCustomProvider,
  deleteKey,
  getAllProviders,
  getGroups,
  getRawKeyById,
  listCustomProviders,
  listKeys,
  markKeyStatus,
  resetGroupsToDefault,
  removeModelFromGroup,
  moveModelToGroup,
  updateGroup,
  updateKey,
  getVision,
  updateVision,
  resetVisionToDefault
} from '../config/store.js';
import { buildStagePlanCandidates, completeTurnState, testProviderKey, testProviderModelRequest } from '../router/failover.js';
import { getProviderModels } from '../router/modelLimits.js';
import { readDebugLog, readGatewayLogs } from '../utils/debugLog.js';
import { listCaptures, readCapture } from '../utils/requestCapture.js';
import { readProviderErrors, clearProviderErrors } from '../utils/errorLog.js';
import { getTokenStats } from '../utils/tokenSaver.js';
import { getArchiveStats, recallMemory } from '../utils/memoryArchive.js';
import { getMode, setMode } from '../utils/modeState.js';
import { searchFileChunks } from '../utils/fileChunker.js';
import { analyzeImage, storeImage, recallImage, recallImageNote, listImageNotes, imageInspectionStatus, inspectImage, originalImage, findImages, deleteImage } from '../utils/imageArchive.js';
import { createPlan, getPlan, nextStage, completeStage, finishPlan } from '../utils/stagePlans.js';
import { usageSummary, getBudgets, setBudget } from '../utils/usageLedger.js';
import sttRoutes from './stt.js';
import { summarizeRequest } from '../utils/summarizer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const MCP_SERVER_PATH = path.join(PROJECT_ROOT, 'mcp', 'server.js');

const router = express.Router();
const MAX_SINGLE_FILE_RECALL_CHARS = 1_000_000;

function getClientPaths() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  let claudeDesktopPath = path.join(appData, 'Claude', 'claude_desktop_config.json');
  const claude3pConfig = path.join(localAppData, 'Claude-3p', 'claude_desktop_config.json');
  const packagesDir = path.join(localAppData, 'Packages');
  if (fs.existsSync(claude3pConfig)) {
    claudeDesktopPath = claude3pConfig;
  } else if (fs.existsSync(packagesDir)) {
    const msixDir = fs.readdirSync(packagesDir).find((d) => d.startsWith('Claude_'));
    if (msixDir) {
      claudeDesktopPath = path.join(packagesDir, msixDir, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json');
    }
  }

  return {
    opencodePath: path.join(home, '.config', 'opencode', 'opencode.json'),
    claudeDesktopPath,
    mcpServerPath: MCP_SERVER_PATH
  };
}

function buildClientConfigs() {
  const { opencodePath, claudeDesktopPath, mcpServerPath } = getClientPaths();

  const opencodeConfig = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      'studio-index-gateway': {
        npm: '@ai-sdk/openai-compatible',
        name: 'Studio Index AI Gateway',
        options: {
          baseURL: 'http://localhost:4000/v1',
          apiKey: 'local-gateway'
        },
        models: {
          OPUS: { name: 'OPUS (Architecture / Hard Debugging)' },
          SONNET: { name: 'SONNET (Everyday React / Tailwind / Supabase)' },
          HAIKU: { name: 'HAIKU (Fast Simple Tasks)' }
        }
      }
    }
  };

  const claudeDesktopConfig = {
    mcpServers: {
      'studio-index-gateway': {
        command: 'node',
        args: [mcpServerPath]
      }
    }
  };

  const antigravityConfig = {
    baseUrl: 'http://localhost:4000/v1',
    apiKey: 'local-gateway',
    models: ['OPUS', 'SONNET', 'HAIKU'],
    anthropicBaseUrl: 'http://localhost:4000'
  };

  return {
    paths: { opencodePath, claudeDesktopPath, mcpServerPath },
    opencodeConfig,
    claudeDesktopConfig,
    antigravityConfig
  };
}

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

// Sensitive local file and plan data must not be readable by arbitrary websites.
router.use(['/chunks', '/plans', '/memory', '/images', '/mcp', '/keys', '/turns', '/stt'], (req, res, next) => {
  const origin = req.get('origin');
  if (!origin) return next();
  try {
    const parsed = new URL(origin);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || parsed.host !== req.get('host')) {
      return res.status(403).json({ error: 'Cross-origin access to local file and plan data is forbidden' });
    }
    return next();
  } catch { return res.status(403).json({ error: 'Invalid origin' }); }
});

// Offline speech to text (microphone on this computer). Behind the local-origin guard above.
router.use('/stt', sttRoutes);

// A deliberately narrow bridge: other MCP tools include arbitrary shell and external image sends.
// They are not exposed here, so extension safety/approval policies cannot be bypassed.
router.post('/mcp/web-search', async (req, res) => {
  const { query, max_results, force_google } = req.body || {};
  if (typeof query !== 'string' || !query.trim() || query.length > 1000 ||
      (max_results !== undefined && (!Number.isInteger(max_results) || max_results < 1 || max_results > 10)) ||
      (force_google !== undefined && typeof force_google !== 'boolean')) {
    return res.status(400).json({ error: 'Invalid search arguments.' });
  }
  const client = new McpClient({ name: 'studio-index-extension-search', version: '1.0.0' }, { capabilities: {} });
  let closed = false;
  const close = () => { if (!closed) { closed = true; void client.close().catch(() => {}); } };
  const timer = setTimeout(close, 60000);
  res.once('close', close);
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_SERVER_PATH], cwd: PROJECT_ROOT, stderr: 'pipe' }));
    const result = await client.callTool({ name: 'web_search', arguments: { query: query.trim(), ...(max_results !== undefined ? { max_results } : {}), ...(force_google !== undefined ? { force_google } : {}) } });
    if (!res.destroyed) res.json({ ok: !result.isError, content: (result.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').slice(0, 20000) });
  } catch (err) {
    if (!res.destroyed) res.status(502).json({ error: `MCP search failed: ${String(err?.message || err).slice(0, 300)}` });
  } finally { clearTimeout(timer); close(); }
});

// Only non-shell MCP tools are bridged here. Shell, mode and original-image operations
// continue through the extension's policy-aware tools rather than a generic bypass.
router.post('/mcp/read-tool', async (req, res) => {
  const { name, arguments: args } = req.body || {};
  if (!['ask_opus', 'ask_sonnet', 'ask_haiku', 'fetch_url'].includes(name) || !args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 12000) {
    return res.status(400).json({ error: 'Invalid MCP tool or arguments.' });
  }
  if (name === 'fetch_url' && (typeof args.url !== 'string' || args.url.length > 2000 || !/^https?:\/\//i.test(args.url) || (args.screenshot !== undefined && typeof args.screenshot !== 'boolean') || (args.include_html !== undefined && typeof args.include_html !== 'boolean'))) {
    return res.status(400).json({ error: 'Invalid URL, screenshot or include_html flag.' });
  }
  if (name.startsWith('ask_') && (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 10000 || (args.system !== undefined && (typeof args.system !== 'string' || args.system.length > 2000)))) {
    return res.status(400).json({ error: 'Invalid model prompt.' });
  }
  const safeArgs = name === 'fetch_url' ? { url: args.url, screenshot: args.screenshot === true, include_html: args.include_html === true } : { prompt: args.prompt, ...(args.system ? { system: args.system } : {}) };
  // A full-page capture describes up to 4 screenshot sections with the image models: allow it time.
  const limitMs = name === 'fetch_url' ? (safeArgs.screenshot ? 300000 : 90000) : 60000;
  const client = new McpClient({ name: 'studio-index-extension-tools', version: '1.0.0' }, { capabilities: {} });
  let closed = false;
  const close = () => { if (!closed) { closed = true; void client.close().catch(() => {}); } };
  const timer = setTimeout(close, limitMs); res.once('close', close);
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_SERVER_PATH], cwd: PROJECT_ROOT, stderr: 'pipe' }));
    const result = await client.callTool({ name, arguments: safeArgs }, undefined, { timeout: limitMs });
    if (!res.destroyed) res.json({ ok: !result.isError, content: (result.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').slice(0, name === 'fetch_url' ? 60000 : 24000) });
  } catch (err) {
    if (!res.destroyed) res.status(502).json({ error: `MCP tool failed: ${String(err?.message || err).slice(0, 300)}` });
  } finally { clearTimeout(timer); close(); }
});

router.get('/memory', (req, res) => {
  try {
    const id = String(req.query.id || '');
    const query = String(req.query.query || '');
    if (/^image_[a-f0-9]{64}_note_[a-f0-9]{64}$/.test(id)) {
      const note = recallImageNote(id);
      return note ? res.json({ entries: [note] }) : res.status(404).json({ error: 'Image note not found' });
    }
    if (/^image_[a-f0-9]{64}$/.test(id)) {
      const image = recallImage(id);
      return image ? res.json({ entries: [image] }) : res.status(404).json({ error: 'Image not found' });
    }
    const notesMatch = /^image_notes:(image_[a-f0-9]{64})(?::(\d+))?$/.exec(query);
    if (notesMatch) return res.json({ entries: [listImageNotes(notesMatch[1], Number(notesMatch[2] || 0))] });
    if (query.startsWith('images:')) return res.json({ entries: findImages(query.slice(7)) });
    const idMatch = /^chunk_(file_[a-f0-9]{32})_(\d+)$/.exec(id);
    const queryMatch = /^file:(file_[a-f0-9]{32})\s+([\s\S]+)$/.exec(query);
    if (idMatch || queryMatch) {
      const queryText = queryMatch?.[2].trim();
      const readAll = !!queryMatch && queryText.toLowerCase() === 'all';
      const line = queryText && /^line:(\d+)$/.exec(queryText);
      const result = searchFileChunks(idMatch
        ? { fileId: idMatch[1], chunk: Number(idMatch[2]) }
        : readAll
          ? { fileId: queryMatch[1] }
          : { fileId: queryMatch[1], ...(line ? { line: Number(line[1]) } : { query: queryText }) });
      if (!result) return res.status(404).json({ error: 'Indexed file not found' });
      const matches = result.chunks;
      if (readAll) {
        const totalChars = matches.reduce((total, chunk) => total + chunk.text.length, 0);
        if (totalChars > MAX_SINGLE_FILE_RECALL_CHARS) {
          return res.status(413).json({ error: `File is ${totalChars} characters; one-shot recall is limited to ${MAX_SINGLE_FILE_RECALL_CHARS}. Use targeted searches or retrieve selected chunk IDs.` });
        }
        const { chunks, ...meta } = result;
        return res.json({ entries: [{ ...meta, fullText: true, content: chunks.map((chunk) => chunk.text).join('') }] });
      }
      return res.json({ entries: [{ ...result, chunks: matches.slice(0, 1), totalMatches: matches.length,
        matchingChunkNumbers: matches.slice(0, 100).map(c => c.number), truncated: matches.length > 1 }] });
    }
    return res.json({ entries: recallMemory({ id, query }) });
  } catch (err) { return res.status(400).json({ error: err.message }); }
});

// Kairo's request summaries (detailed + short), written by the Groq models.
router.post('/summarize', async (req, res) => {
  const transcript = typeof req.body?.transcript === 'string' ? req.body.transcript : '';
  if (!transcript.trim()) return res.status(400).json({ error: 'transcript required' });
  try { res.json(await summarizeRequest(transcript)); }
  catch (err) { res.status(503).json({ error: err.message }); }
});

router.post('/images/analyze', async (req, res) => {
  try { res.json(await analyzeImage(req.body || {})); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/images/store', (req, res) => {
  try { res.json(storeImage(req.body || {})); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.get('/images/search', (req, res) => {
  try { res.json({ images: findImages(req.query.query) }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/images/:id/inspection-status', (req, res) => {
  try { res.json(imageInspectionStatus(req.params.id, req.body?.question)); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/images/:id/inspect', async (req, res) => {
  try {
    const status = imageInspectionStatus(req.params.id, req.body?.question);
    let approved = false;
    if (!status.cached) {
      const configured = process.env.IMAGE_INSPECTION_APPROVAL_SECRET || '';
      const supplied = String(req.get('X-Image-Approval-Secret') || '');
      const a = Buffer.from(configured), b = Buffer.from(supplied);
      if (configured.length < 32 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(403).json({ error: 'Image re-inspection requires a configured local approval secret and explicit user approval.' });
      }
      approved = true;
    }
    res.json(await inspectImage(req.params.id, req.body?.question, { approved, reason: req.body?.reason }));
  }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.get('/images/:id/original', (req, res) => {
  try {
    const image = originalImage(req.params.id);
    if (!image) return res.status(404).json({ error: 'Image not found' });
    res.setHeader('Content-Type', image.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(image.path);
  } catch (err) { res.status(400).json({ error: err.message }); }
});
router.delete('/images/:id', (req, res) => {
  try { res.json({ deleted: deleteImage(req.params.id) }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/chunks/search', (req, res) => {
  try {
    if (!req.query.fileId) return res.status(400).json({ error: 'fileId is required' });
    const result = searchFileChunks({ fileId: req.query.fileId, chunk: req.query.chunk, query: req.query.query, line: req.query.line });
    if (!result) return res.status(404).json({ error: 'File not found' });
    res.json(result);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/plans', (req, res) => {
  try { res.status(201).json(createPlan(req.body)); } catch (err) { res.status(400).json({ error: err.message }); }
});
router.get('/plans/:id', (req, res) => {
  try { const plan = getPlan(req.params.id); if (!plan) return res.status(404).json({ error: 'Plan not found' }); res.json(plan); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.get('/plans/:id/next', (req, res) => {
  try { res.json(nextStage(req.params.id)); } catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/plans/:id/stages/:number/complete', (req, res) => {
  try { res.json(completeStage(req.params.id, Number(req.params.number), req.body)); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/plans/:id/finalize', (req, res) => {
  try { res.json(finishPlan(req.params.id, req.body)); } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/logs', (_req, res) => {
  res.json({ logs: readGatewayLogs() });
});

router.get('/state', (_req, res) => {
  res.json({
    providers: Object.values(getAllProviders()),
    customProviders: listCustomProviders(),
    keys: listKeys(),
    groups: getGroups(),
    vision: getVision(),
    groupDescriptions: GROUP_DESCRIPTIONS,
    tokenStats: getTokenStats(),
    archiveStats: getArchiveStats(),
    mode: getMode()
  });
});

// Token usage per provider key today, what is left (reported by the provider or estimated from
// your budget), and totals per model tier. Used by the Kairo usage panel.
router.get('/usage', (_req, res) => {
  const keys = listKeys().filter((k) => k.enabled !== false).map((k) => ({ id: k.id, providerId: k.providerId, label: k.label, status: k.status }));
  res.json(usageSummary({ keys, providers: Object.values(getAllProviders()), groups: getGroups() }));
});

router.get('/usage/budgets', (_req, res) => res.json(getBudgets()));

router.put('/usage/budgets/:providerId', (req, res) => {
  const providerId = String(req.params.providerId || '');
  if (!getAllProviders()[providerId]) return res.status(404).json({ error: 'Unknown provider' });
  try { res.json(setBudget(providerId, req.body?.tokensPerDay ?? null)); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/mode', (req, res) => {
  const { mode } = req.body || {};
  const updated = setMode(mode);
  res.json({ ok: true, mode: updated });
});

router.post('/detect-prefix', (req, res) => {
  const { apiKey } = req.body || {};
  const providerId = detectProviderByPrefix(apiKey);
  res.json({ providerId });
});

router.post('/keys', (req, res) => {
  try {
    const { providerId: explicitProvider, apiKey, label, accountId } = req.body || {};
    const detected = detectProviderByPrefix(apiKey);
    const providerId = explicitProvider || detected;

    if (!providerId) {
      return res.status(400).json({
        error: 'Could not auto-detect provider. Please choose a provider from the dropdown.'
      });
    }

    if (providerId === 'cloudflare' && !String(accountId || '').trim()) {
      return res.status(400).json({
        error: 'Cloudflare Workers AI requires your Cloudflare Account ID.'
      });
    }

    const providerDef = getAllProviders()[providerId];
    const cleanAccountId = String(accountId || '').trim();
    if (cleanAccountId && providerDef?.accountIdPattern && !new RegExp(providerDef.accountIdPattern).test(cleanAccountId)) {
      return res.status(400).json({ error: `${providerDef.accountIdLabel || 'Account ID'} may contain only letters, digits and dashes.` });
    }

    const created = addKey({ providerId, apiKey, label, accountId });
    res.status(201).json({ key: created, detectedProvider: detected });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/keys/:id', (req, res) => {
  const updated = updateKey(req.params.id, req.body || {});
  if (!updated) return res.status(404).json({ error: 'Key not found' });
  res.json({ key: updated });
});

router.delete('/keys/:id', (req, res) => {
  const deleted = deleteKey(req.params.id);
  if (!deleted) return res.status(404).json({ error: 'Key not found' });
  res.json({ ok: true });
});

router.post('/turns/:id/complete', (req, res) => {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid turn ID' });
  }
  return res.json({ ok: completeTurnState(req.params.id) });
});

router.post('/keys/:id/test', async (req, res) => {
  const keyRecord = getRawKeyById(req.params.id);
  if (!keyRecord) return res.status(404).json({ error: 'Key not found' });

  const result = await testProviderKey({
    providerId: keyRecord.providerId,
    apiKey: keyRecord.apiKey,
    accountId: keyRecord.accountId
  });

  if (result.ok) {
    markKeyStatus(keyRecord.id, 'Active', null);
    return res.json({ ok: true, status: 'Active' });
  }

  if (result.status === 429) {
    markKeyStatus(keyRecord.id, 'Rate-Limited', result.error, 60 * 1000);
    return res.json({ ok: false, status: 'Rate-Limited', error: result.error });
  }

  if (result.status === 401 || result.status === 403 || result.status === 498) {
    markKeyStatus(keyRecord.id, 'Invalid', result.error);
    return res.json({ ok: false, status: 'Invalid', error: result.error });
  }

  return res.json({ ok: false, status: keyRecord.status, error: result.error });
});

router.get('/keys/:id/models', async (req, res) => {
  const keyRecord = getRawKeyById(req.params.id);
  if (!keyRecord) return res.status(404).json({ error: 'Key not found' });
  const provider = getAllProviders()[keyRecord.providerId];
  if (!provider) return res.status(404).json({ error: 'Provider not found' });
  if (provider.retired) return res.status(410).json({ error: 'This provider is retired.' });
  if (provider.requiresAccountId && !keyRecord.accountId) return res.status(400).json({ error: 'Provider account ID is required.' });

  try {
    const models = await getProviderModels({ provider, apiKey: keyRecord.apiKey, accountId: keyRecord.accountId });
    const chatModels = models.filter((model) => {
      if (model.available === false) return false;
      if (provider.id === 'nvidia' && /embed|rerank|guard|safety|detector|calibration|nvclip|gliner/i.test(model.id)) return false;
      if (model.category && !/llm|text generation/i.test(model.category)) return false;
      if (model.endpoints.length) return model.endpoints.some((endpoint) => /chat|generatecontent/i.test(endpoint));
      if (model.outputModalities.length) return model.outputModalities.some((modality) => /text/i.test(modality));
      return true;
    });
    return res.json({ models: chatModels.map(({ id, name, contextWindow, maxOutputTokens, features }) => ({ id, name, contextWindow, maxOutputTokens, features })) });
  } catch (err) {
    return res.status(502).json({ error: err.message || 'Could not load this provider model catalog.' });
  }
});

router.post('/keys/:id/test-chat', async (req, res) => {
  const keyRecord = getRawKeyById(req.params.id);
  if (!keyRecord) return res.status(404).json({ error: 'Key not found' });
  const provider = getAllProviders()[keyRecord.providerId];
  if (!provider) return res.status(404).json({ error: 'Provider not found' });
  if (provider.retired) return res.status(410).json({ error: 'This provider is retired.' });
  const modelId = String(req.body?.modelId || '').trim();
  const message = String(req.body?.message || '').trim();
  if (!modelId || modelId.length > 200 || !message || message.length > 4000) {
    return res.status(400).json({ error: 'Choose a model and enter a message (up to 4000 characters).' });
  }

  const result = await testProviderModelRequest({
    providerId: keyRecord.providerId,
    apiKey: keyRecord.apiKey,
    accountId: keyRecord.accountId,
    modelId,
    message
  });
  if (!result.ok) {
    return res.status(result.status === 400 ? 400 : 502).json({
      error: result.error || `Model test failed (HTTP ${result.status || 'unknown'}).`,
      upstreamStatus: result.status || null
    });
  }
  return res.json({ provider: provider.name, modelId, output: result.output, usage: result.usage || null });
});

router.post('/custom-providers', (req, res) => {
  try {
    const result = addCustomProvider(req.body || {});
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/custom-providers/:id', (req, res) => {
  const ok = deleteCustomProvider(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Custom provider not found' });
  res.json({ ok: true });
});

router.put('/groups/:groupName', (req, res) => {
  try {
    const { models } = req.body || {};
    if (!Array.isArray(models)) {
      return res.status(400).json({ error: 'models array is required' });
    }
    const normalized = models.map((model) => {
      if (!model || typeof model !== 'object' || Array.isArray(model)) return model;
      const next = { ...model };
      for (const field of ['contextWindow', 'maxInputTokens', 'maxOutputTokens']) {
        if (next[field] === undefined || next[field] === null || next[field] === '') {
          delete next[field];
          continue;
        }
        const value = Number(next[field]);
        if (!Number.isSafeInteger(value) || value < 1 || value > 10_000_000) {
          throw new Error(`${field} must be a positive token count no greater than 10000000`);
        }
        next[field] = value;
      }
      return next;
    });
    const updated = updateGroup(req.params.groupName.toUpperCase(), normalized);
    res.json({ models: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/groups/:groupName/models', (req, res) => {
  try {
    const created = addModelToGroup(req.params.groupName.toUpperCase(), req.body || {});
    res.status(201).json({ model: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Remove a model from a group for good (the dashboard asks first).
router.delete('/groups/:groupName/models/:entryId', (req, res) => {
  try {
    const removed = removeModelFromGroup(req.params.groupName.toUpperCase(), req.params.entryId);
    res.json({ ok: true, removed });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Move a model to another group: { to: "OPUS" | "SONNET" | "HAIKU" }. No duplicates in the target.
router.post('/groups/:groupName/models/:entryId/move', (req, res) => {
  try {
    const to = String(req.body?.to || '').toUpperCase();
    const result = moveModelToGroup(req.params.groupName.toUpperCase(), req.params.entryId, to);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Who carries out a plan stage of each group, in order: Groq workers, then that group's main
// models as the last resort. Shown on Kairo's plan approval screen. No keys are returned.
router.get('/stage-workers', (_req, res) => {
  const groups = getGroups();
  const providers = getAllProviders();
  const keyed = new Set(listKeys().filter((k) => k.enabled !== false && k.status !== 'Invalid').map((k) => k.providerId));
  const out = {};
  for (const group of ['OPUS', 'SONNET', 'HAIKU']) {
    const chain = buildStagePlanCandidates(group, groups).map((m) => ({
      displayName: m.displayName || m.modelId,
      provider: providers[m.providerId]?.name || m.providerId,
      modelId: m.modelId,
      worker: Boolean(m._worker),
      fromGroup: m._group,
      ready: keyed.has(m.providerId)
    }));
    out[group] = { workers: chain.filter((m) => m.worker), mains: chain.filter((m) => !m.worker) };
  }
  res.json(out);
});

// Image reading: every image becomes a text description made by these models, top to bottom.
router.get('/vision', (_req, res) => {
  const keyed = new Set(listKeys().filter((k) => k.enabled !== false && k.status !== 'Invalid').map((k) => k.providerId));
  res.json({ models: getVision().map((m) => ({ ...m, ready: keyed.has(m.providerId) })) });
});
router.put('/vision', (req, res) => {
  try { res.json({ models: updateVision(req.body?.models) }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.post('/vision/reset', (_req, res) => {
  res.json({ models: resetVisionToDefault() });
});

router.post('/groups/reset', (_req, res) => {
  const groups = resetGroupsToDefault();
  res.json({ groups });
});

router.get('/captures', (_req, res) => {
  res.json({ captures: listCaptures() });
});

router.get('/captures/:file', (req, res) => {
  const capture = readCapture(req.params.file);
  if (!capture) return res.status(404).json({ error: 'Capture not found' });
  res.json(capture);
});

// Unusual provider errors (common ones like 429/503 and timeouts are left out). Newest first.
router.get('/errors', (req, res) => {
  res.json({ errors: readProviderErrors(Math.min(Number(req.query.limit) || 100, 100)) });
});

router.delete('/errors', (_req, res) => {
  res.json({ ok: clearProviderErrors() });
});

router.get('/debug-logs', (_req, res) => {
  res.json(readDebugLog());
});

router.get('/client-configs', (_req, res) => {
  res.json(buildClientConfigs());
});

router.post('/configure-client', (req, res) => {
  const { target } = req.body || {};
  const configs = buildClientConfigs();

  try {
    if (target === 'opencode') {
      const targetPath = configs.paths.opencodePath;
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const existing = readJsonOrEmpty(targetPath);
      const merged = {
        ...existing,
        $schema: existing.$schema || 'https://opencode.ai/config.json',
        provider: {
          ...(existing.provider || {}),
          ...configs.opencodeConfig.provider
        }
      };
      fs.writeFileSync(targetPath, JSON.stringify(merged, null, 2), 'utf8');
      return res.json({
        ok: true,
        target: 'opencode',
        path: targetPath,
        message: `OpenCode Desktop configured at ${targetPath}`
      });
    }

    if (target === 'claude-desktop') {
      const targetPath = configs.paths.claudeDesktopPath;
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const existing = readJsonOrEmpty(targetPath);
      const merged = {
        ...existing,
        mcpServers: {
          ...(existing.mcpServers || {}),
          ...configs.claudeDesktopConfig.mcpServers
        }
      };
      fs.writeFileSync(targetPath, JSON.stringify(merged, null, 2), 'utf8');
      return res.json({
        ok: true,
        target: 'claude-desktop',
        path: targetPath,
        message: `Claude Desktop configured at ${targetPath}`
      });
    }

    return res.status(400).json({ error: `Unknown target: ${target}` });
  } catch (err) {
    return res.status(500).json({ error: `Failed to write config: ${err.message}` });
  }
});

export default router;
