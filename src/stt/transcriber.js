// Loads the speech model in a worker thread on first use, keeps it warm, and unloads it after
// 10 idle minutes to give the memory (≈1 GB) back.
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { modelFiles, modelPresent } from './model.js';
import { parseWav, levels } from './wav.js';

const require = createRequire(import.meta.url);
const IDLE_MS = 10 * 60 * 1000;
let worker = null;
let loading = null;
let idleTimer = null;
let nextId = 1;
const waiting = new Map();

export function addonStatus() {
  try { require.resolve('sherpa-onnx-node'); require('sherpa-onnx-node'); return { ok: true }; }
  catch (err) { return { ok: false, error: String(err?.message || err).split('\n')[0].slice(0, 300) }; }
}
export function isLoaded() { return Boolean(worker) && !loading; }

function call(msg, transfer) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer);
  });
}

function stop() {
  clearTimeout(idleTimer);
  const w = worker; worker = null; loading = null;
  for (const { reject } of waiting.values()) reject(new Error('The speech model was unloaded.'));
  waiting.clear();
  if (w) void w.terminate();
}
export const unloadModel = stop;

async function ensureWorker() {
  if (worker && !loading) return;
  if (loading) return loading;
  if (!modelPresent()) throw new Error('The speech model is not installed. Open the gateway dashboard (Connect Clients → Voice input) and download it, or run: npm run stt:setup');
  const addon = addonStatus();
  if (!addon.ok) throw new Error(`The speech engine (sherpa-onnx-node) is not installed: run npm install in the gateway folder. (${addon.error})`);
  worker = new Worker(new URL('./worker.js', import.meta.url));
  worker.on('message', (m) => { const w = waiting.get(m.id); if (!w) return; waiting.delete(m.id); if (m.ok) w.resolve(m); else w.reject(new Error(m.error)); });
  worker.on('error', (err) => { for (const { reject } of waiting.values()) reject(err); waiting.clear(); worker = null; loading = null; });
  worker.on('exit', () => { worker = null; loading = null; });
  const threads = Math.max(1, Math.min(4, Math.floor((os.cpus()?.length || 2) / 2)));
  loading = call({ type: 'load', files: modelFiles(), threads }).then(() => { loading = null; }, (err) => { stop(); throw err; });
  return loading;
}

/** Load the model ahead of time (e.g. when recording starts) so the result comes back faster. */
export function warmUp() { return ensureWorker().catch(() => {}); }

/** Too short or silent recordings get a helpful note without running any recogniser (null = go ahead). */
export function quickCheck(samples, sampleRate) {
  const seconds = samples.length / sampleRate;
  const { peak } = levels(samples);
  if (seconds < 0.3) return { text: '', seconds, peak, note: 'The recording was too short.' };
  if (peak < 0.003) return { text: '', seconds, peak, note: 'No sound was recorded. Check that your microphone is the default input and not muted, and (Windows) that Settings → Privacy & security → Microphone allows desktop apps.' };
  return null;
}

export async function transcribeSamples(samples, sampleRate) {
  const seconds = samples.length / sampleRate;
  const { peak, rms } = levels(samples);
  const early = quickCheck(samples, sampleRate);
  if (early) return early;
  await ensureWorker();
  clearTimeout(idleTimer);
  const started = Date.now();
  const copy = new Float32Array(samples);
  const result = await call({ type: 'transcribe', samples: copy, sampleRate }, [copy.buffer]);
  idleTimer = setTimeout(stop, IDLE_MS);
  idleTimer.unref?.();
  const text = result.text;
  return { text, seconds, peak, rms, ms: Date.now() - started, ...(text ? {} : { note: 'No speech was recognised. Speak a little closer to the microphone.' }) };
}

export async function transcribeWav(buffer) {
  const wav = parseWav(buffer);
  return transcribeSamples(wav.samples, wav.sampleRate);
}
