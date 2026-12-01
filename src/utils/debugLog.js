import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../data');
const ERROR_LOG_PATH = path.join(DATA_DIR, 'last-claude-error.json');
const GATEWAY_LOGS_PATH = path.join(DATA_DIR, 'gateway-logs.json');
const MAX_GATEWAY_LOGS = 50;

export function appendGatewayLog(entry) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    let logs = [];
    if (fs.existsSync(GATEWAY_LOGS_PATH)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(GATEWAY_LOGS_PATH, 'utf8'));
        if (Array.isArray(parsed)) logs = parsed;
      } catch {}
    }
    logs.push({
      timestamp: new Date().toISOString(),
      ...entry
    });
    if (logs.length > MAX_GATEWAY_LOGS) {
      logs = logs.slice(-MAX_GATEWAY_LOGS);
    }
    fs.writeFileSync(GATEWAY_LOGS_PATH, JSON.stringify(logs, null, 2), 'utf8');
  } catch (err) {
    console.error('[GATEWAY_LOG_WRITE_ERR]', err.message);
  }
}

export function readGatewayLogs() {
  try {
    if (!fs.existsSync(GATEWAY_LOGS_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(GATEWAY_LOGS_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeDebugLog(entry) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const payload = {
      timestamp: new Date().toISOString(),
      ...entry
    };
    fs.writeFileSync(ERROR_LOG_PATH, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.error('[DEBUG_LOG_WRITE_ERR]', err.message);
  }
}

export function readDebugLog() {
  try {
    if (!fs.existsSync(ERROR_LOG_PATH)) {
      return { ok: true, message: 'No Claude/gateway errors logged yet.' };
    }
    return JSON.parse(fs.readFileSync(ERROR_LOG_PATH, 'utf8'));
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
