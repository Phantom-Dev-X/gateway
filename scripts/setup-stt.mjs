// Downloads the offline speech model (Parakeet TDT 0.6B v2, English, ≈480 MB) into data/stt/.
// Same as the Download button on the dashboard (Connect Clients → Voice input).
import { downloadModel, modelDir, modelPresent, MODEL_BYTES } from '../src/stt/model.js';

if (modelPresent()) { console.log(`Speech model already installed in ${modelDir()}`); process.exit(0); }
let last = -1;
try {
  await downloadModel({
    onProgress: (got) => {
      const pct = Math.floor((got / MODEL_BYTES) * 100);
      if (pct !== last && pct % 5 === 0) { last = pct; process.stdout.write(`\rDownloading speech model… ${pct}%`); }
    }
  });
  console.log(`\nInstalled in ${modelDir()}. Restart is not needed.`);
} catch (err) {
  console.error(`\nFailed: ${err.message}`);
  process.exit(1);
}
