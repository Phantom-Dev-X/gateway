#!/usr/bin/env node
/**
 * Cloudflare Workers AI diagnostic.   Run from the gateway folder:   node scripts/test-cloudflare.mjs [modelId]
 * Uses the Cloudflare key + Account ID saved in data/config.json. The key is never printed.
 *  1. Is the gateway code on disk up to date, and is the RUNNING gateway using it (needs a restart after a pull)?
 *  2. Cloudflare directly: plain text messages (normal + streaming).
 *  3. Cloudflare directly: messages as content arrays (what some apps send) → shows Cloudflare's rule.
 *  4. Through the running gateway with content arrays (the case from the error log).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const model = process.argv[2] || '@cf/openai/gpt-oss-120b';
const gateway = process.env.GATEWAY_URL || 'http://localhost:4000';
let secret = '';
const hide = (t) => (secret ? String(t).split(secret).join('***') : String(t));
const short = (t, n = 300) => hide(t).replace(/\s+/g, ' ').slice(0, n);
const line = (ok, label, detail = '') => console.log(`${ok === null ? '•' : ok ? '✔' : '✘'} ${label}${detail ? `\n    ${detail}` : ''}`);

console.log(`\nCloudflare diagnostic: model ${model}\n`);

// 1. Code on disk and the running gateway
let head = '';
try { head = execSync('git log --oneline -1', { cwd: root }).toString().trim(); } catch { head = '(git not available)'; }
const adapter = fs.readFileSync(path.join(root, 'src/router/adapters/openaiCompat.js'), 'utf8');
const diskFix = adapter.includes('flattenTextContent(upstreamBody)');
line(diskFix, 'Fix present in the code on disk', `git: ${head}`);
let running = null;
try {
  const h = await (await fetch(`${gateway}/health`)).json();
  running = Array.isArray(h.features) && h.features.includes('flatten-content-v2');
  line(running, running ? 'Running gateway has the fix' : 'Running gateway is OLD code: stop it (Ctrl+C) and start it again', `started: ${h.startedAt || 'unknown (older build)'}`);
} catch (e) {
  line(false, `Gateway not reachable at ${gateway}`, short(e.message));
}

// Key
let cfg;
try { cfg = JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8')); }
catch (e) { line(false, 'Could not read data/config.json', short(e.message)); process.exit(1); }
const keys = (cfg.keys || []).filter((k) => k.providerId === 'cloudflare');
const key = keys.find((k) => k.enabled !== false && k.status !== 'Disabled') || keys[0];
if (!key?.apiKey) { line(false, 'No Cloudflare key saved in the gateway (data/config.json)'); process.exit(1); }
if (!key.accountId) { line(false, `Cloudflare key "${key.label || key.id}" has no Account ID`); process.exit(1); }
secret = key.apiKey;
line(null, `Using key "${key.label || key.id}" (status: ${key.status || 'unknown'}, ${keys.length} Cloudflare key${keys.length === 1 ? '' : 's'} saved)`);

const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${key.accountId}/ai/v1/chat/completions`;
const asText = [{ role: 'system', content: 'You are a test. Reply briefly.' }, { role: 'user', content: 'Say OK.' }];
const asArrays = [{ role: 'system', content: [{ type: 'text', text: 'You are a test. Reply briefly.' }] }, { role: 'user', content: [{ type: 'text', text: 'Say OK.' }] }];

async function call(url, body, auth = true) {
  const t = Date.now();
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, ms: Date.now() - t };
  } catch (e) { return { status: 0, ok: false, text: e.message, ms: Date.now() - t }; }
}
const reply = (r) => {
  if (!r.ok) return `HTTP ${r.status}: ${short(r.text)}`;
  try { const j = JSON.parse(r.text); return `HTTP ${r.status} in ${r.ms}ms: "${short(j.choices?.[0]?.message?.content ?? '', 160)}"`; }
  catch { return `HTTP ${r.status} in ${r.ms}ms: ${short(r.text, 200)}`; }
};

console.log('');
// 2. Direct, plain text
const a = await call(cfUrl, { model, messages: asText, max_tokens: 200 });
line(a.ok, 'Cloudflare direct, plain text', reply(a));
const s = await call(cfUrl, { model, messages: asText, max_tokens: 200, stream: true });
const streamed = s.ok && /data:/.test(s.text);
line(streamed, 'Cloudflare direct, plain text, streaming', s.ok ? `HTTP ${s.status} in ${s.ms}ms, ${(s.text.match(/data:/g) || []).length} chunks` : reply(s));
// 3. Direct, arrays
const b = await call(cfUrl, { model, messages: asArrays, max_tokens: 200 });
line(null, 'Cloudflare direct, content arrays (some apps send this)', b.ok ? `accepted: ${reply(b)}` : `rejected as expected: ${reply(b)}`);
// 4. Through the gateway, arrays
const g = await call(`${gateway}/v1/chat/completions`, { model: 'OPUS', messages: asArrays, max_tokens: 200 }, false);
line(g.ok, 'Through the gateway (OPUS), content arrays', reply(g));

console.log('\nDiagnosis:');
if (!a.ok) console.log('- Cloudflare rejects even a plain request: the key, Account ID, model or quota is the problem (see the error above), not the chat.');
else if (running === false) console.log('- Cloudflare works. The gateway that is running is old code: stop it completely and start it again, then re-run this test.');
else if (!g.ok && /array' not in 'string'/.test(g.text)) console.log('- The gateway still sends arrays. Send this whole output to your assistant.');
else if (!g.ok) console.log('- Cloudflare works directly, but the gateway call failed for another reason (above). Send this output to your assistant.');
else console.log('- All good: Cloudflare works and the gateway converts content arrays. If an app still fails, the problem is in that app\'s request; send the error.');
console.log('');
