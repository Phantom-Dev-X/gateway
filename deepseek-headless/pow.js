// DeepSeekHashV1 — the exact hash behind chat.deepseek.com's proof-of-work.
// Keccak-f[1600] sponge with SHA3-256 parameters (rate 136 bytes, 0x06..0x80 padding,
// 32-byte digest) but the permutation runs rounds 1..23 (round 0 is SKIPPED).
// Verified against published golden vectors (see pow.test.cjs).
"use strict";

const RC_HI = new Uint32Array(24);
const RC_LO = new Uint32Array(24);
{
  // Round constants of Keccak-f[1600], as hi/lo pairs (big-endian constants, little-endian lanes).
  const RC = [
    "0000000000000001", "0000000000008082", "800000000000808a", "8000000080008000",
    "000000000000808b", "0000000080000001", "8000000080008081", "8000000000008009",
    "000000000000008a", "0000000000000088", "0000000080008009", "000000008000000a",
    "000000008000808b", "800000000000008b", "8000000000008089", "8000000000008003",
    "8000000000008002", "8000000000000080", "000000000000800a", "800000008000000a",
    "8000000080008081", "8000000000008080", "0000000080000001", "8000000080008008",
  ];
  for (let i = 0; i < 24; i++) {
    const h = parseInt(RC[i].slice(0, 8), 16) >>> 0;
    const l = parseInt(RC[i].slice(8), 16) >>> 0;
    RC_HI[i] = h; RC_LO[i] = l;
  }
}

// rho rotation offsets by [x][y], flat index x*5+y (same mapping as the verified Python port).
const ROT = new Uint8Array(25);
{
  const R = [
    [0, 36, 3, 41, 18],
    [1, 44, 10, 45, 2],
    [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56],
    [27, 20, 39, 8, 14],
  ];
  for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) ROT[x * 5 + y] = R[x][y];
}

function keccakF(hi, lo) {
  const chi = new Uint32Array(5), clo = new Uint32Array(5);
  const bhi = new Uint32Array(25), blo = new Uint32Array(25);
  for (let rnd = 1; rnd < 24; rnd++) {
    // theta
    for (let x = 0; x < 5; x++) {
      let h = 0, l = 0;
      for (let y = 0; y < 5; y++) { const i = x * 5 + y; h ^= hi[i]; l ^= lo[i]; }
      chi[x] = h; clo[x] = l;
    }
    for (let x = 0; x < 5; x++) {
      const ph = chi[(x + 4) % 5], pl = clo[(x + 4) % 5];
      const rh = chi[(x + 1) % 5], rl = clo[(x + 1) % 5];
      const n = 1;
      const dh = ph ^ ((rh << n) | (rl >>> (32 - n)));
      const dl = pl ^ ((rl << n) | (rh >>> (32 - n)));
      for (let y = 0; y < 5; y++) { const i = x * 5 + y; hi[i] ^= dh; lo[i] ^= dl; }
    }
    // rho + pi
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const i = x * 5 + y;
        const j = (y) * 5 + ((2 * x + 3 * y) % 5); // B[y][(2x+3y)%5]
        const n = ROT[i];
        let nh, nl;
        if (n === 0) { nh = hi[i]; nl = lo[i]; }
        else if (n < 32) {
          nh = ((hi[i] << n) | (lo[i] >>> (32 - n))) >>> 0;
          nl = ((lo[i] << n) | (hi[i] >>> (32 - n))) >>> 0;
        } else if (n === 32) { nh = lo[i]; nl = hi[i]; }
        else {
          const m = n - 32;
          nh = ((lo[i] << m) | (hi[i] >>> (32 - m))) >>> 0;
          nl = ((hi[i] << m) | (lo[i] >>> (32 - m))) >>> 0;
        }
        bhi[j] = nh; blo[j] = nl;
      }
    }
    // chi
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const i = x * 5 + y;
        const i1 = ((x + 1) % 5) * 5 + y, i2 = ((x + 2) % 5) * 5 + y;
        hi[i] = (bhi[i] ^ ((~bhi[i1]) & bhi[i2])) >>> 0;
        lo[i] = (blo[i] ^ ((~blo[i1]) & blo[i2])) >>> 0;
      }
    }
    // iota (round 0 skipped: this starts at RC[1])
    hi[0] = (hi[0] ^ RC_HI[rnd]) >>> 0;
    lo[0] = (lo[0] ^ RC_LO[rnd]) >>> 0;
  }
}

/** DeepSeekHashV1 of a message shorter than 136 bytes (always true for POW inputs). */
function dsHash(msg) {
  const buf = typeof msg === "string" ? Buffer.from(msg, "utf8") : Buffer.from(msg);
  if (buf.length >= 136) throw new Error("dsHash: single-block only (<136 bytes)");
  const block = Buffer.alloc(136);
  buf.copy(block);
  block[buf.length] = 0x06;
  block[135] ^= 0x80;
  const hi = new Uint32Array(25), lo = new Uint32Array(25);
  for (let j = 0; j < 17; j++) {
    const x = j % 5, y = (j / 5) | 0, i = x * 5 + y;
    lo[i] = block.readUInt32LE(j * 8);
    hi[i] = block.readUInt32LE(j * 8 + 4);
  }
  keccakF(hi, lo);
  const out = Buffer.alloc(32);
  for (let j = 0; j < 4; j++) {
    const x = j % 5, y = (j / 5) | 0, i = x * 5 + y;
    out.writeUInt32LE(lo[i], j * 8);
    out.writeUInt32LE(hi[i], j * 8 + 4);
  }
  return out;
}

/**
 * Solve one challenge: find nonce in [0, difficulty) such that
 * dsHash(`${salt}_${expireAt}_${nonce}`) equals the challenge (hex). ~0.2-1s at difficulty 144000.
 */
function solve({ salt, expireAt, challenge, difficulty }) {
  const target = Buffer.from(String(challenge), "hex");
  const prefix = `${salt}_${expireAt}_`;
  for (let nonce = 0; nonce < difficulty; nonce++) {
    const h = dsHash(prefix + nonce);
    if (h.equals(target)) return nonce;
  }
  throw new Error(`POW: no solution below difficulty ${difficulty} (challenge expired or bad params)`);
}

/** The base64 value for the x-ds-pow-response header. */
function buildPowResponse({ algorithm, challenge, salt, answer, signature, targetPath }) {
  return Buffer.from(JSON.stringify({
    algorithm: algorithm || "DeepSeekHashV1",
    challenge, salt, answer, signature,
    target_path: targetPath,
  })).toString("base64");
}

module.exports = { dsHash, solve, buildPowResponse };
