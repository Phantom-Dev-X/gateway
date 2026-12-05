// Offline speech to text (English): record from the microphone on this computer and transcribe with
// Parakeet, or (Windows, until Parakeet is installed) with the speech recogniser built into Windows. Used by Kairo's mic button and the dashboard. Mounted under /api/stt behind the same
// local-origin guard as other sensitive routes, so web pages cannot start the microphone.
import express from 'express';
import { MODEL_NAME, download, downloadModel, modelPresent } from '../stt/model.js';
import { addonStatus, isLoaded, transcribeWav, warmUp } from '../stt/transcriber.js';
import { cancelRecording, recorderKind, recordingState, startRecording, stopRecording } from '../stt/recorder.js';
import { transcribeWithWindows, windowsSpeechAvailable } from '../stt/windowsSpeech.js';

const router = express.Router();
let cachedKind;
const kind = () => (cachedKind === undefined ? (cachedKind = recorderKind()) : cachedKind);

/** 'parakeet' when its engine and model are installed, else 'windows' on Windows, else null. */
function chooseEngine(addon = addonStatus(), present = modelPresent()) {
  if (addon.ok && present) return 'parakeet';
  if (windowsSpeechAvailable()) return 'windows';
  return null;
}

export function sttStatus() {
  const addon = addonStatus();
  const present = modelPresent();
  const using = chooseEngine(addon, present);
  return {
    model: MODEL_NAME,
    language: 'English',
    ready: Boolean(using) && Boolean(kind()),
    using,
    parakeetReady: using === 'parakeet',
    engine: addon,
    modelPresent: present,
    loaded: isLoaded(),
    recorder: kind(),
    download: { ...download },
    recording: recordingState()
  };
}

async function transcribe(wav) {
  const using = chooseEngine();
  if (using === 'windows') return { ...(await transcribeWithWindows(wav)), engine: 'windows' };
  return { ...(await transcribeWav(wav)), engine: 'parakeet' };
}

router.get('/status', (_req, res) => res.json(sttStatus()));

router.post('/setup', (_req, res) => {
  if (modelPresent()) return res.json({ ok: true, already: true, status: sttStatus() });
  if (!download.active) downloadModel().catch((err) => console.error('[stt] model download failed:', err.message));
  res.status(202).json({ ok: true, started: true, status: sttStatus() });
});

router.post('/start', async (_req, res) => {
  const status = sttStatus();
  if (!status.ready) {
    const why = status.using && !status.recorder ? 'No audio recorder was found on this computer.'
      : !status.engine.ok ? 'The speech engine is not installed: run npm install in the gateway folder, then restart the gateway.'
      : !status.modelPresent ? 'The speech model is not downloaded yet: open the gateway dashboard → Connect Clients → Voice input → Download.'
        : 'No audio recorder was found on this computer.';
    return res.status(409).json({ error: why, status });
  }
  try {
    const recording = await startRecording();
    if (status.using === 'parakeet') void warmUp(); // load the model while the user speaks
    res.json({ ok: true, recording });
  } catch (err) {
    res.status(err.code === 'BUSY' ? 409 : 500).json({ error: err.message });
  }
});

router.post('/stop', async (_req, res) => {
  try {
    const { wav } = await stopRecording();
    res.json({ ok: true, ...(await transcribe(wav)) });
  } catch (err) {
    res.status(err.code === 'IDLE' ? 409 : 500).json({ error: err.message });
  }
});

router.post('/cancel', async (_req, res) => {
  try { res.json({ ok: true, ...(await cancelRecording()) }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

/** Transcribe a WAV the client recorded itself: { audio: base64 or data:audio/wav;base64,… }. */
router.post('/transcribe', async (req, res) => {
  const audio = String(req.body?.audio || '').replace(/^data:audio\/[\w.+-]+;base64,/, '');
  if (!audio || audio.length > 40 * 1024 * 1024) return res.status(400).json({ error: 'Send audio as a base64 WAV (up to 30 MB).' });
  try { res.json({ ok: true, ...(await transcribe(Buffer.from(audio, 'base64'))) }); }
  catch (err) { res.status(/WAV|Unsupported/.test(err.message) ? 400 : 500).json({ error: err.message }); }
});

export default router;
