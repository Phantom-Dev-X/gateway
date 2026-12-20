// DeepSeekHashV1 tests: published golden vectors + a mint-and-solve roundtrip.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { dsHash, solve, buildPowResponse } = require('./pow.js');

test('golden vector 1 (published)', () => {
  assert.equal(dsHash('a40318e6b7af56bf27cf_1790959021012_58595').toString('hex'),
    '168efa309e5a73033fc82dde4333bbc6515da440ef961574f73f99cbe7b397ad');
});

test('golden vector 2 (published)', () => {
  assert.equal(dsHash('0b846826f9b7ab6000f6_1790959592240_44460').toString('hex'),
    'ab9178c48249ac301272e3e24b9a5aef207e593add3003bfd7a8fb8abb572079');
});

test('not plain SHA3-256 (round 0 really is skipped)', () => {
  const plain = crypto.createHash('sha3-256').update('a40318e6b7af56bf27cf_1790959021012_58595').digest('hex');
  assert.notEqual(plain, '168efa309e5a73033fc82dde4333bbc6515da440ef961574f73f99cbe7b397ad');
});

test('mint a challenge the way the server does, then solve it', () => {
  const difficulty = 20000;
  const salt = crypto.randomBytes(10).toString('hex');
  const expireAt = Date.now() + 60000;
  const answer = crypto.randomInt(0, difficulty);
  const challenge = dsHash(`${salt}_${expireAt}_${answer}`).toString('hex');
  const found = solve({ salt, expireAt, challenge, difficulty });
  assert.equal(found, answer);
});

test('buildPowResponse packs the exact header shape', () => {
  const b64 = buildPowResponse({ algorithm: 'DeepSeekHashV1', challenge: 'ab', salt: 'cd', answer: 42, signature: 'sig', targetPath: '/api/v0/chat/completion' });
  const obj = JSON.parse(Buffer.from(b64, 'base64').toString());
  assert.deepEqual(obj, { algorithm: 'DeepSeekHashV1', challenge: 'ab', salt: 'cd', answer: 42, signature: 'sig', target_path: '/api/v0/chat/completion' });
});

test('solver speed is acceptable at real difficulty 144000', () => {
  const difficulty = 144000;
  const salt = '3417d1e654cdf7c338b2';
  const expireAt = 1797682508014;
  const answer = 96302; // from the real captured logs
  const challenge = dsHash(`${salt}_${expireAt}_${answer}`).toString('hex');
  const t0 = Date.now();
  const found = solve({ salt, expireAt, challenge, difficulty });
  const ms = Date.now() - t0;
  assert.equal(found, answer);
  assert.ok(ms < 8000, `solved in ${ms}ms — too slow`);
});
