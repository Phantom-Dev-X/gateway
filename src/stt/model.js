// The offline speech model: NVIDIA Parakeet TDT 0.6B v2 (English), int8 export by sherpa-onnx.
// Downloaded once (≈480 MB archive, ≈510 MB on disk) into data/stt/, checked by size and SHA-256.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const MODEL_NAME = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8';
export const MODEL_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${MODEL_NAME}.tar.bz2`;
export const MODEL_BYTES = 482440461;
export const MODEL_SHA256 = '6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714';
const FILES = { encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx', joiner: 'joiner.int8.onnx', tokens: 'tokens.txt' };
const MIN_BYTES = { encoder: 400e6, decoder: 5e6, joiner: 1e6, tokens: 5000 };

const here = path.dirname(fileURLToPath(import.meta.url));
export function sttRoot() { return process.env.KAIRO_STT_DIR ? path.resolve(process.env.KAIRO_STT_DIR) : path.resolve(here, '../../data/stt'); }
export function modelDir() { return path.join(sttRoot(), MODEL_NAME); }
export function modelFiles() {
  const dir = modelDir();
  return Object.fromEntries(Object.entries(FILES).map(([k, f]) => [k, path.join(dir, f)]));
}
export function modelPresent() {
  const files = modelFiles();
  return Object.entries(files).every(([k, f]) => { try { return fs.statSync(f).size >= MIN_BYTES[k]; } catch { return false; } });
}

export const download = { active: false, received: 0, total: MODEL_BYTES, phase: '', error: '' };

function tarCommand() {
  // On Windows use the built-in tar.exe (bsdtar, reads .bz2). A Git Bash/GNU tar on PATH would read
  // "C:\..." as a remote host.
  if (process.platform === 'win32') return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return 'tar';
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited with ${code}: ${err.slice(0, 300)}`))));
  });
}

/** Download, verify and unpack the model. Safe to call again: it returns at once if already present. */
export async function downloadModel({ fetchImpl = fetch, url = MODEL_URL, bytes = MODEL_BYTES, sha256 = MODEL_SHA256, onProgress, present = modelPresent } = {}) {
  if (present()) return { ok: true, already: true };
  if (download.active) throw new Error('The speech model is already downloading.');
  Object.assign(download, { active: true, received: 0, total: bytes, phase: 'downloading', error: '' });
  const root = sttRoot();
  fs.mkdirSync(root, { recursive: true });
  const archive = path.join(root, `${MODEL_NAME}.tar.bz2`);
  const part = `${archive}.part`;
  try {
    const res = await fetchImpl(url, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(part);
    const body = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body;
    await new Promise((resolve, reject) => {
      body.on('data', (chunk) => {
        hash.update(chunk);
        download.received += chunk.length;
        onProgress?.(download.received, bytes);
        if (!out.write(chunk)) { body.pause(); out.once('drain', () => body.resume()); }
      });
      body.on('end', () => out.end(resolve));
      body.on('error', reject);
      out.on('error', reject);
    });
    if (download.received !== bytes) throw new Error(`Download incomplete (${download.received} of ${bytes} bytes). Try again.`);
    const digest = hash.digest('hex');
    if (sha256 && digest !== sha256) throw new Error('The downloaded file failed its SHA-256 check and was deleted.');
    fs.renameSync(part, archive);
    download.phase = 'unpacking';
    await run(tarCommand(), ['-xjf', archive, '-C', root]);
    if (!present()) throw new Error('The model files are missing after unpacking.');
    download.phase = 'done';
    return { ok: true };
  } catch (err) {
    download.error = String(err?.message || err);
    download.phase = 'failed';
    throw err;
  } finally {
    download.active = false;
    for (const f of [part, archive]) { try { fs.rmSync(f, { force: true }); } catch { /* in use */ } }
  }
}
