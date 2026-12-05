import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';

const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-empty-'));
after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
// The real model is optional for the test run: tests that need it are skipped when it is absent.
const realDir = [process.env.KAIRO_STT_TEST_DIR, path.resolve('data/stt'), path.join(os.homedir(), '.cache/stt')]
  .find((d) => d && fs.existsSync(path.join(d, 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', 'encoder.int8.onnx')));

const { parseWav, encodeWav, levels } = await import('../src/stt/wav.js');
const { startRecording, stopRecording, cancelRecording, recordingState, _resetRecorder } = await import('../src/stt/recorder.js');
const model = await import('../src/stt/model.js');
const { transcribeSamples } = await import('../src/stt/transcriber.js');

test('WAV reader: 16-bit mono round trip, 8-bit stereo, float, extensible, and bad files', () => {
  const tone = Float32Array.from({ length: 1600 }, (_, i) => Math.sin(i / 5) * 0.5);
  const back = parseWav(encodeWav(tone, 16000));
  assert.equal(back.sampleRate, 16000); assert.equal(back.samples.length, 1600);
  assert.ok(Math.abs(back.samples[100] - tone[100]) < 1e-3);
  assert.ok(levels(back.samples).peak > 0.49);
  // 8-bit stereo at 11025 Hz (what MCI produces if the 16 kHz setting is ignored)
  const h = Buffer.alloc(44); const data = Buffer.from([128, 255, 0, 128]);
  h.write('RIFF', 0); h.writeUInt32LE(40, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(11025, 24); h.writeUInt32LE(22050, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(8, 34); h.write('data', 36); h.writeUInt32LE(0, 40);
  const st = parseWav(Buffer.concat([h, data]));
  assert.equal(st.sampleRate, 11025); assert.equal(st.samples.length, 2);
  assert.ok(Math.abs(st.samples[0] - 0.496) < 0.01); assert.ok(Math.abs(st.samples[1] + 0.5) < 0.01);
  const f = Buffer.from(encodeWav(new Float32Array(4))); f.writeUInt16LE(3, 20); f.writeUInt16LE(32, 34); f.writeUInt16LE(4, 32); f.writeFloatLE(0.25, 44);
  assert.ok(Math.abs(parseWav(f).samples[0] - 0.25) < 1e-6, '32-bit float');
  const adpcm = Buffer.from(encodeWav(new Float32Array(4))); adpcm.writeUInt16LE(2, 20);
  assert.throws(() => parseWav(Buffer.alloc(10)), /Not a WAV/);
  assert.throws(() => parseWav(adpcm), /Unsupported WAV encoding/);
});

test('silence and too-short recordings give a clear note without loading the model', async () => {
  const silent = await transcribeSamples(new Float32Array(16000), 16000);
  assert.equal(silent.text, ''); assert.match(silent.note, /No sound was recorded/);
  const short = await transcribeSamples(new Float32Array(1000).fill(0.3), 16000);
  assert.match(short.note, /too short/);
});

function fakeWindowsRecorder({ failWith } = {}) {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    const { KAIRO_REC_OUT: out, KAIRO_REC_STOP: stop, KAIRO_REC_CANCEL: cancel } = opts.env;
    setTimeout(() => {
      if (failWith) { child.stderr.write(failWith); child.emit('close', 1); return; }
      child.stdout.write('RECORDING\r\n');
      const poll = setInterval(() => {
        if (fs.existsSync(stop)) { clearInterval(poll); fs.writeFileSync(out, encodeWav(new Float32Array(8000).fill(0.2))); child.emit('close', 0); }
        else if (fs.existsSync(cancel)) { clearInterval(poll); child.emit('close', 0); }
      }, 10);
    }, 20);
    return child;
  };
  return { spawnImpl, calls };
}

test('recorder (Windows path): start waits for the mic, stop returns the WAV, cancel discards, one at a time', async () => {
  _resetRecorder();
  const fake = fakeWindowsRecorder();
  const state = await startRecording({ kind: 'windows-mci', spawnImpl: fake.spawnImpl });
  assert.equal(state.active, true); assert.equal(recordingState().active, true);
  assert.equal(fake.calls[0].cmd, 'powershell.exe');
  const script = Buffer.from(fake.calls[0].args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /winmm\.dll/); assert.match(script, /samplespersec 16000/); assert.match(script, /save kairorec/);
  await assert.rejects(startRecording({ kind: 'windows-mci', spawnImpl: fake.spawnImpl }), /Already recording/);
  const { wav } = await stopRecording();
  assert.equal(parseWav(wav).samples.length, 8000);
  assert.equal(recordingState().active, false);
  assert.ok(!fs.existsSync(path.dirname(fake.calls[0].env.KAIRO_REC_OUT)), 'temporary files removed');
  await startRecording({ kind: 'windows-mci', spawnImpl: fake.spawnImpl });
  assert.deepEqual(await cancelRecording(), { cancelled: true });
  await assert.rejects(stopRecording(), /Not recording/);
});

test('recorder: a microphone error explains the Windows privacy setting', async () => {
  _resetRecorder();
  const fake = fakeWindowsRecorder({ failWith: 'Exception: MCI error 328 (The specified device is not open or is not recognized by MCI.) on: record kairorec' });
  await assert.rejects(startRecording({ kind: 'windows-mci', spawnImpl: fake.spawnImpl }), /not recognized by MCI.*Privacy & security → Microphone/s);
  assert.equal(recordingState().active, false);
});

test('model download: checks size and SHA-256, cleans up, unpacks with tar', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-dl-'));
  process.env.KAIRO_STT_DIR = root;
  try {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-src-'));
    fs.mkdirSync(path.join(src, model.MODEL_NAME));
    fs.writeFileSync(path.join(src, model.MODEL_NAME, 'tokens.txt'), 'a 0\n');
    const archive = path.join(src, 'm.tar.bz2');
    assert.equal(spawnSync('tar', ['-cjf', archive, '-C', src, model.MODEL_NAME]).status, 0);
    const bytes = fs.readFileSync(archive);
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const fetchImpl = async () => new Response(bytes, { status: 200 });
    await assert.rejects(model.downloadModel({ fetchImpl, bytes: bytes.length, sha256: 'f'.repeat(64), present: () => false }), /SHA-256/);
    await assert.rejects(model.downloadModel({ fetchImpl, bytes: bytes.length + 5, sha256: sha, present: () => false }), /incomplete/);
    assert.deepEqual(fs.readdirSync(root), [], 'no partial files left behind');
    let unpacked = false;
    const ok = await model.downloadModel({ fetchImpl, bytes: bytes.length, sha256: sha, present: () => (unpacked = fs.existsSync(path.join(root, model.MODEL_NAME, 'tokens.txt'))) });
    assert.equal(ok.ok, true); assert.equal(unpacked, true);
    assert.deepEqual(fs.readdirSync(root), [model.MODEL_NAME], 'archive removed after unpacking');
    assert.equal(model.download.phase, 'done');
    fs.rmSync(src, { recursive: true, force: true });
  } finally { delete process.env.KAIRO_STT_DIR; fs.rmSync(root, { recursive: true, force: true }); }
});

async function startAdmin() {
  const { default: express } = await import('express');
  const { default: admin } = await import('../src/routes/admin.js');
  const app = express(); app.use(express.json({ limit: '50mb' })); app.use('/api', admin);
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  return { server, base: `http://127.0.0.1:${server.address().port}/api/stt` };
}

test('API: status, start refused with a reason when the model is missing, web pages cannot use the mic', async () => {
  process.env.KAIRO_STT_DIR = emptyDir;
  const { server, base } = await startAdmin();
  try {
    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.language, 'English'); assert.equal(status.modelPresent, false); assert.equal(status.ready, false);
    assert.equal(status.engine.ok, true, 'sherpa-onnx-node is installed');
    const start = await fetch(`${base}/start`, { method: 'POST' });
    assert.equal(start.status, 409); assert.match((await start.json()).error, /not downloaded/);
    const evil = await fetch(`${base}/start`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
    assert.equal((await fetch(`${base}/transcribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio: Buffer.from('nope').toString('base64') }) })).status, 400);
  } finally { delete process.env.KAIRO_STT_DIR; await new Promise((r) => server.close(r)); }
});

test('real model: transcribes speech accurately through the API', { skip: !realDir && 'speech model not downloaded' }, async () => {
  process.env.KAIRO_STT_DIR = realDir;
  const { server, base } = await startAdmin();
  try {
    const wavPath = [path.join(realDir, 'jfk.wav'), path.join(realDir, model.MODEL_NAME, 'test_wavs', '0.wav')].find((p) => fs.existsSync(p) && fs.statSync(p).size > 1000);
    const res = await fetch(`${base}/transcribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio: fs.readFileSync(wavPath).toString('base64') }) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    if (wavPath.endsWith('jfk.wav')) assert.equal(body.text, 'And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country.');
    else assert.match(body.text, /old portrait/);
    assert.ok(body.ms < 30000);
    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.loaded, true); assert.equal(status.modelPresent, true);
  } finally {
    delete process.env.KAIRO_STT_DIR;
    (await import('../src/stt/transcriber.js')).unloadModel();
    await new Promise((r) => server.close(r));
  }
});

// ── Windows built-in recogniser (fallback until Parakeet is installed) ─────────────────────────────
import { tidyPhrases, parseOutput, transcribeWithWindows, windowsSpeechAvailable } from '../src/stt/windowsSpeech.js';

function fakePowerShell(stdoutText, { code = 0, onSpawn } = {}) {
  return (file, args, opts) => {
    onSpawn?.(file, args, opts);
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    setImmediate(() => { child.stdout.emit('data', Buffer.from(stdoutText)); child.emit('close', code); });
    return child;
  };
}

function toneWav(seconds = 1.5, rate = 16000) {
  const s = new Float32Array(Math.floor(seconds * rate));
  for (let i = 0; i < s.length; i++) s[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / rate);
  return Buffer.from(encodeWav(s, rate));
}

test('windows fallback: phrases become sentences; only offered on Windows', () => {
  assert.equal(tidyPhrases(['add a dark mode toggle', ' to the settings page ', '', 'is that okay?']), 'Add a dark mode toggle. To the settings page. Is that okay?');
  assert.equal(windowsSpeechAvailable('win32'), true);
  assert.equal(windowsSpeechAvailable('linux'), false);
  assert.deepEqual(parseOutput('RECOGNIZER en-GB\r\nTEXT hello world\r\nDONE\r\n'), { culture: 'en-GB', text: 'Hello world.', finished: true });
  assert.throws(() => parseOutput('NO_RECOGNIZER fr-FR\r\n'), (err) => err.code === 'NO_RECOGNIZER' && /Speech/.test(err.message) && /fr-FR/.test(err.message));
});

test('windows fallback: writes a 16-bit PCM file for powershell, returns tidy text, cleans up', async () => {
  let seenFile = '';
  const r = await transcribeWithWindows(toneWav(), {
    spawnImpl: fakePowerShell('RECOGNIZER en-US\r\nTEXT please open the readme\r\nTEXT and fix the typo\r\nDONE\r\n', {
      onSpawn: (file, args, opts) => {
        assert.equal(file, 'powershell.exe');
        assert.ok(args.includes('-EncodedCommand'));
        seenFile = opts.env.KAIRO_SPEECH_WAV;
        const w = parseWav(fs.readFileSync(seenFile));
        assert.equal(w.sampleRate, 16000);
      }
    })
  });
  assert.equal(r.text, 'Please open the readme. And fix the typo.');
  assert.equal(r.recognizer, 'en-US');
  assert.ok(seenFile && !fs.existsSync(seenFile), 'temp file removed');
  // Silence never reaches powershell.
  let spawned = false;
  const silent = await transcribeWithWindows(Buffer.from(encodeWav(new Float32Array(16000))), { spawnImpl: () => { spawned = true; } });
  assert.match(silent.note, /No sound was recorded/); assert.equal(spawned, false);
  // A failure with no text is reported.
  await assert.rejects(transcribeWithWindows(toneWav(), { spawnImpl: fakePowerShell('', { code: 1 }) }), /Windows speech recognition failed/);
  await assert.rejects(transcribeWithWindows(toneWav(), { spawnImpl: fakePowerShell('NO_RECOGNIZER \r\n', { code: 3 }) }), /not installed/);
});
