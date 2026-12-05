// Records the default microphone to a 16 kHz mono WAV file, with nothing to install:
//  - Windows: PowerShell + winmm.dll MCI (part of every Windows).
//  - Linux: arecord (ALSA). macOS: sox's rec (brew install sox).
// One recording at a time. Stopping is signalled with a file, which works the same in every shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

export const MAX_SECONDS = 300;

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$out = $env:KAIRO_REC_OUT; $stop = $env:KAIRO_REC_STOP; $cancel = $env:KAIRO_REC_CANCEL; $max = [int]$env:KAIRO_REC_MAX
Add-Type -Namespace KairoRec -Name Mci -MemberDefinition @'
[DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern int mciSendString(string command, System.Text.StringBuilder ret, int retLength, IntPtr callback);
[DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern bool mciGetErrorString(int error, System.Text.StringBuilder text, int length);
'@
function Mci([string]$cmd) {
  $r = [KairoRec.Mci]::mciSendString($cmd, $null, 0, [IntPtr]::Zero)
  if ($r -ne 0) { $b = New-Object System.Text.StringBuilder 256; [void][KairoRec.Mci]::mciGetErrorString($r, $b, 256); throw "MCI error $r ($($b.ToString())) on: $cmd" }
}
try {
  Mci 'open new type waveaudio alias kairorec'
  Mci 'set kairorec time format ms bitspersample 16 channels 1 samplespersec 16000 bytespersec 32000 alignment 2'
  Mci 'record kairorec'
  [Console]::Out.WriteLine('RECORDING'); [Console]::Out.Flush()
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while (-not (Test-Path -LiteralPath $stop) -and -not (Test-Path -LiteralPath $cancel) -and $sw.Elapsed.TotalSeconds -lt $max) { Start-Sleep -Milliseconds 50 }
  Mci 'stop kairorec'
  if (-not (Test-Path -LiteralPath $cancel)) { Mci ('save kairorec "' + $out + '"') }
  [Console]::Out.WriteLine('SAVED'); [Console]::Out.Flush()
} finally {
  [void][KairoRec.Mci]::mciSendString('close kairorec', $null, 0, [IntPtr]::Zero)
}
`;

function has(cmd) {
  try { return spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }).status === 0; } catch { return false; }
}

/** Which recorder this machine can use, or null. */
export function recorderKind(platform = process.platform) {
  if (platform === 'win32') return 'windows-mci';
  if (platform === 'linux' && has('arecord')) return 'arecord';
  if (has('rec')) return 'sox';
  return null;
}

let current = null;

export function recordingState() {
  if (!current) return { active: false };
  return { active: true, startedAt: current.startedAt, seconds: Math.round((Date.now() - current.startedAt) / 100) / 10, maxSeconds: MAX_SECONDS };
}

/** Start recording; resolves once the microphone is actually recording. */
export async function startRecording({ spawnImpl = spawn, kind = recorderKind(), maxSeconds = MAX_SECONDS } = {}) {
  if (current) throw Object.assign(new Error('Already recording.'), { code: 'BUSY' });
  if (!kind) throw new Error('No audio recorder found on this computer (Linux: install alsa-utils; macOS: brew install sox).');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-rec-'));
  const file = path.join(dir, 'speech.wav');
  const stopFile = path.join(dir, 'stop');
  const cancelFile = path.join(dir, 'cancel');
  let child;
  if (kind === 'windows-mci') {
    const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, KAIRO_REC_OUT: file, KAIRO_REC_STOP: stopFile, KAIRO_REC_CANCEL: cancelFile, KAIRO_REC_MAX: String(maxSeconds) }
    });
  } else if (kind === 'arecord') {
    child = spawnImpl('arecord', ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', '-d', String(maxSeconds), file], { stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    child = spawnImpl('rec', ['-q', '-r', '16000', '-c', '1', '-b', '16', file, 'trim', '0', String(maxSeconds)], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const rec = { child, file, dir, stopFile, cancelFile, kind, startedAt: Date.now(), stderr: '', exited: null };
  child.stderr?.on('data', (d) => { rec.stderr = (rec.stderr + d).slice(-2000); });
  rec.exited = new Promise((resolve) => { child.on('close', (code) => resolve(code)); child.on('error', (err) => { rec.stderr += String(err?.message || err); resolve(-1); }); });
  current = rec;
  try {
    if (kind === 'windows-mci') {
      // Wait for the script to confirm the microphone opened (the first run compiles a small helper).
      await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('The microphone did not start within 15 seconds.')), 15000);
        child.stdout.on('data', (d) => { out += d; if (out.includes('RECORDING')) { clearTimeout(timer); resolve(); } });
        rec.exited.then(() => { clearTimeout(timer); reject(new Error(`Could not open the microphone. ${cleanError(rec.stderr)}`)); });
      });
    } else {
      // arecord/rec start immediately; fail fast if they exit at once (no device, permission).
      const early = await Promise.race([rec.exited, new Promise((r) => setTimeout(() => r('running'), 300))]);
      if (early !== 'running') throw new Error(`Could not open the microphone. ${cleanError(rec.stderr)}`);
    }
    rec.startedAt = Date.now();
    return recordingState();
  } catch (err) {
    current = null;
    try { child.kill(); } catch { /* gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function cleanError(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (/MCI error/i.test(t)) {
    const m = /MCI error \d+ \(([^)]*)\)/.exec(t);
    return `${m ? m[1] : t.slice(0, 200)} Check Windows Settings → Privacy & security → Microphone: allow desktop apps to use the microphone, and that a microphone is plugged in.`;
  }
  return t.slice(0, 300);
}

async function finish(rec, cancel) {
  fs.writeFileSync(cancel ? rec.cancelFile : rec.stopFile, '');
  if (rec.kind !== 'windows-mci') { try { rec.child.kill('SIGINT'); } catch { /* gone */ } }
  const timeout = new Promise((r) => setTimeout(() => r('timeout'), 10000));
  const code = await Promise.race([rec.exited, timeout]);
  if (code === 'timeout') { try { rec.child.kill(); } catch { /* gone */ } }
  return code;
}

/** Stop and return the WAV bytes (the temporary files are removed). */
export async function stopRecording() {
  const rec = current;
  if (!rec) throw Object.assign(new Error('Not recording.'), { code: 'IDLE' });
  current = null;
  const seconds = (Date.now() - rec.startedAt) / 1000;
  try {
    await finish(rec, false);
    if (!fs.existsSync(rec.file)) throw new Error(`The recording was not saved. ${cleanError(rec.stderr)}`);
    return { wav: fs.readFileSync(rec.file), seconds };
  } finally {
    fs.rmSync(rec.dir, { recursive: true, force: true });
  }
}

export async function cancelRecording() {
  const rec = current;
  if (!rec) return { cancelled: false };
  current = null;
  try { await finish(rec, true); } finally { fs.rmSync(rec.dir, { recursive: true, force: true }); }
  return { cancelled: true };
}

/** For tests. */
export function _resetRecorder() { current = null; }
