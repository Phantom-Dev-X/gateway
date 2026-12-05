// Minimal WAV reader: PCM 8/16/24/32-bit and 32-bit float, any channel count, mixed down to mono
// Float32 samples in [-1, 1] (what the speech model expects).

export function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file.');
  }
  let fmt = null;
  let dataStart = -1;
  let dataLen = 0;
  for (let p = 12; p + 8 <= buf.length;) {
    const id = buf.toString('ascii', p, p + 4);
    let size = buf.readUInt32LE(p + 4);
    const body = p + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14)
      };
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first 2 bytes of the sub-format GUID.
      if (fmt.format === 0xfffe && size >= 26) fmt.format = buf.readUInt16LE(body + 24);
    } else if (id === 'data') {
      dataStart = body;
      // Recorders stopped abruptly can leave 0 or 0xFFFFFFFF here: use the rest of the file.
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      dataLen = size;
      break;
    }
    p = body + size + (size % 2);
  }
  if (!fmt) throw new Error('WAV file has no format chunk.');
  if (dataStart < 0) throw new Error('WAV file has no audio data.');
  const { format, channels, sampleRate, bits } = fmt;
  if (!channels || !sampleRate) throw new Error('WAV file has an invalid format.');
  const bytes = bits / 8;
  if (!((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && bits === 32))) {
    throw new Error(`Unsupported WAV encoding (format ${format}, ${bits}-bit).`);
  }
  const frame = bytes * channels;
  const frames = Math.floor(dataLen / frame);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const o = dataStart + i * frame + c * bytes;
      let v;
      if (format === 3) v = buf.readFloatLE(o);
      else if (bits === 8) v = (buf[o] - 128) / 128;
      else if (bits === 16) v = buf.readInt16LE(o) / 32768;
      else if (bits === 24) v = buf.readIntLE(o, 3) / 8388608;
      else v = buf.readInt32LE(o) / 2147483648;
      sum += v;
    }
    out[i] = sum / channels;
  }
  return { samples: out, sampleRate, channels, bits, seconds: frames / sampleRate };
}

/** Loudness check, so a silent microphone gives a clear message instead of an empty result. */
export function levels(samples) {
  let peak = 0; let sq = 0;
  for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; sq += a * a; }
  return { peak, rms: samples.length ? Math.sqrt(sq / samples.length) : 0 };
}

/** 16-bit mono WAV (tests and the dashboard's own recordings). */
export function encodeWav(samples, sampleRate = 16000) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
