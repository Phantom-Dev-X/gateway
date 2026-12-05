// Runs the speech model off the main thread: decoding is synchronous and would otherwise freeze the
// gateway (chat requests, the dashboard) for the second or two it takes.
import { parentPort } from 'node:worker_threads';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let recognizer = null;

parentPort.on('message', (msg) => {
  try {
    if (msg.type === 'load') {
      const sherpa = require('sherpa-onnx-node');
      const f = msg.files;
      recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: f.encoder, decoder: f.decoder, joiner: f.joiner },
          tokens: f.tokens,
          numThreads: msg.threads,
          provider: 'cpu',
          modelType: 'nemo_transducer',
          debug: 0
        },
        decodingMethod: 'greedy_search'
      });
      parentPort.postMessage({ id: msg.id, ok: true });
    } else if (msg.type === 'transcribe') {
      if (!recognizer) throw new Error('Speech model is not loaded.');
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: msg.sampleRate, samples: msg.samples });
      recognizer.decode(stream);
      parentPort.postMessage({ id: msg.id, ok: true, text: String(recognizer.getResult(stream).text || '').trim() });
    }
  } catch (err) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String(err?.message || err) });
  }
});
