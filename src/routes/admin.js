import express from 'express';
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
  updateGroup,
  updateKey
} from '../config/store.js';
import { testProviderKey } from '../router/failover.js';
import { readDebugLog, readGatewayLogs } from '../utils/debugLog.js';
import { getTokenStats } from '../utils/tokenSaver.js';
import { getArchiveStats } from '../utils/memoryArchive.js';
import { getMode, setMode } from '../utils/modeState.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const MCP_SERVER_PATH = path.join(PROJECT_ROOT, 'mcp', 'server.js');

const router = express.Router();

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

router.get('/logs', (_req, res) => {
  res.json({ logs: readGatewayLogs() });
});

router.get('/state', (_req, res) => {
  res.json({
    providers: Object.values(getAllProviders()),
    customProviders: listCustomProviders(),
    keys: listKeys(),
    groups: getGroups(),
    groupDescriptions: GROUP_DESCRIPTIONS,
    tokenStats: getTokenStats(),
    archiveStats: getArchiveStats(),
    mode: getMode()
  });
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

  if (result.status === 401 || result.status === 403) {
    markKeyStatus(keyRecord.id, 'Invalid', result.error);
    return res.json({ ok: false, status: 'Invalid', error: result.error });
  }

  return res.json({ ok: false, status: keyRecord.status, error: result.error });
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
    const updated = updateGroup(req.params.groupName.toUpperCase(), models);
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

router.post('/groups/reset', (_req, res) => {
  const groups = resetGroupsToDefault();
  res.json({ groups });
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
