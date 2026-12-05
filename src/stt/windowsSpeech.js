// Fallback speech to text for Windows when the Parakeet model (or its engine) is not installed:
// the speech recogniser built into Windows (System.Speech, offline, no download). It is less
// accurate than Parakeet and has no punctuation, but it lets the mic button work right away.
// Runs in Windows PowerShell 5.1 (powershell.exe), which ships with Windows and has System.Speech.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { encodeWav, levels, parseWav } from './wav.js';
import { quickCheck } from './transcriber.js';

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$all = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())
$en = @($all | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq 'en' })
if ($en.Count -eq 0) { [Console]::Out.WriteLine('NO_RECOGNIZER ' + (($all | ForEach-Object { $_.Culture.Name }) -join ',')); exit 3 }
$info = $null
foreach ($c in @($env:KAIRO_SPEECH_CULTURE, [Globalization.CultureInfo]::CurrentUICulture.Name, [Globalization.CultureInfo]::CurrentCulture.Name, 'en-US', 'en-GB')) {
  if (-not $info -and $c) { $info = $en | Where-Object { $_.Culture.Name -eq $c } | Select-Object -First 1 }
}
if (-not $info) { $info = $en[0] }
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($info)
try {
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $engine.SetInputToWaveFile($env:KAIRO_SPEECH_WAV)
  # Pauses inside the recording must not end recognition; only the end of the file does.
  $engine.InitialSilenceTimeout = [TimeSpan]::FromMinutes(10)
  $engine.BabbleTimeout = [TimeSpan]::Zero
  [Console]::Out.WriteLine('RECOGNIZER ' + $info.Culture.Name)
  for ($i = 0; $i -lt 2000; $i++) {
    $r = $engine.Recognize()
    if ($null -eq $r) { break }
    if ($r.Text) { [Console]::Out.WriteLine('TEXT ' + $r.Text) }
  }
  [Console]::Out.WriteLine('DONE')
} finally { $engine.Dispose() }
`;

/** Windows has the built-in recogniser; other systems need the Parakeet model. */
export function windowsSpeechAvailable(platform = process.platform) {
  return platform === 'win32';
}

/** Each recognised phrase becomes a sentence: capital first letter, full stop if none. */
export function tidyPhrases(phrases) {
  return phrases
    .map((p) => String(p).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((p) => {
      const s = p.charAt(0).toUpperCase() + p.slice(1);
      return /[.!?…]$/.test(s) ? s : `${s}.`;
    })
    .join(' ');
}

/** Parse the script's output lines. */
export function parseOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const missing = lines.find((l) => l.startsWith('NO_RECOGNIZER'));
  if (missing) {
    const others = missing.slice('NO_RECOGNIZER'.length).trim();
    const err = new Error(`Windows speech recognition for English is not installed${others ? ` (installed: ${others})` : ''}. Add it in Settings → Time & language → Language & region → English → Language options → Speech, or download the Parakeet model in the gateway dashboard (more accurate).`);
    err.code = 'NO_RECOGNIZER';
    throw err;
  }
  const culture = (lines.find((l) => l.startsWith('RECOGNIZER ')) || '').slice(11).trim();
  const phrases = lines.filter((l) => l.startsWith('TEXT ')).map((l) => l.slice(5));
  return { culture, text: tidyPhrases(phrases), finished: lines.some((l) => l.trim() === 'DONE') };
}

/** Transcribe a WAV buffer with Windows' recogniser. */
export async function transcribeWithWindows(wavBuffer, { spawnImpl = spawn } = {}) {
  const wav = parseWav(wavBuffer);
  const seconds = wav.samples.length / wav.sampleRate;
  const early = quickCheck(wav.samples, wav.sampleRate);
  if (early) return early;
  const started = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-speech-'));
  const file = path.join(dir, 'speech.wav');
  // Always hand Windows plain 16-bit PCM mono, whatever the input format was.
  fs.writeFileSync(file, Buffer.from(encodeWav(wav.samples, wav.sampleRate)));
  try {
    const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, KAIRO_SPEECH_WAV: file }
    });
    let stdout = ''; let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const limitMs = Math.max(30000, seconds * 3000 + 15000);
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve('timeout'); }, limitMs);
      child.on('close', (c) => { clearTimeout(timer); resolve(c); });
      child.on('error', (err) => { clearTimeout(timer); stderr += String(err?.message || err); resolve(-1); });
    });
    const parsed = parseOutput(stdout);
    if (code === 'timeout' && !parsed.text) throw new Error('Windows speech recognition took too long.');
    if (code !== 0 && code !== 'timeout' && !parsed.text) {
      throw new Error(`Windows speech recognition failed: ${String(stderr).replace(/\s+/g, ' ').trim().slice(0, 300) || `exit code ${code}`}`);
    }
    const { peak, rms } = levels(wav.samples);
    return {
      text: parsed.text, seconds, peak, rms, ms: Date.now() - started, recognizer: parsed.culture,
      ...(parsed.text ? {} : { note: 'No speech was recognised. Speak a little closer to the microphone.' })
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
