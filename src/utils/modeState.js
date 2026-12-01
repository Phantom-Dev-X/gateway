import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../data');
const MODE_PATH = path.join(DATA_DIR, 'mode.json');

export function getMode() {
  try {
    if (!fs.existsSync(MODE_PATH)) return 'plan';
    const parsed = JSON.parse(fs.readFileSync(MODE_PATH, 'utf8'));
    return parsed.mode === 'build' ? 'build' : 'plan';
  } catch {
    return 'plan';
  }
}

export function setMode(mode) {
  const normalized = mode === 'build' ? 'build' : 'plan';
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(MODE_PATH, JSON.stringify({ mode: normalized, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  return normalized;
}
