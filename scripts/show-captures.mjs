#!/usr/bin/env node
/**
 * Show what was sent in recent FAILED requests.   node scripts/show-captures.mjs [count=1 | file name]
 * For each failure: the client's request (shape: one line per message) and, for every provider the
 * gateway tried, what the gateway sent and the provider's error. Files: data/captures/ (newest 30).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/captures');
const arg = process.argv[2] || '1';
let files = [];
try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse(); } catch { /* none yet */ }
if (!files.length) {
  console.log('\nNo failed requests captured yet (data/captures/ is empty).');
  console.log('Make sure the gateway was restarted after updating, then reproduce the error and run this again.\n');
  process.exit(0);
}
const pick = /^\d+$/.test(arg) ? files.slice(0, Number(arg)) : files.filter((f) => f.includes(arg));
for (const file of pick) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  console.log(`\n=== ${d.timestamp}  ${d.endpoint}  model ${d.requestedModel}  → HTTP ${d.status}`);
  console.log(`${d.status === 200 ? 'Result' : 'Error'}: ${d.summary.replace(/\s+/g, ' ').slice(0, 400)}`);
  console.log(`\nWhat the app sent (${d.incomingShape.messages.length} messages, ${d.incomingShape.tools} tools; fields: ${d.incomingShape.fields.join(', ')}):`);
  for (const l of d.incomingShape.messages) console.log(`  ${l}`);
  if (!d.upstream.length) console.log('\n(No provider received it: the gateway rejected it, or no model had an active key.)');
  for (const u of d.upstream) {
    console.log(`\nWhat the gateway sent to ${u.provider} / ${u.model}  → HTTP ${u.status}`);
    for (const l of u.sentShape.messages) console.log(`  ${l}`);
    console.log(`  fields: ${u.sentShape.fields.join(', ')}`);
    console.log(`  provider said: ${u.error.replace(/\s+/g, ' ').slice(0, 1500)}`);
  }
  console.log(`\nFull details: data/captures/${file}`);
}
console.log(`\n${files.length} captured request${files.length === 1 ? '' : 's'} saved. Show more: node scripts/show-captures.mjs 3\n`);
