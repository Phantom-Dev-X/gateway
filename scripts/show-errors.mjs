#!/usr/bin/env node
/**
 * Show recent UNUSUAL provider errors.   node scripts/show-errors.mjs [count=10]   |   --clear
 * Includes errors where the gateway then moved on and another model answered. Common errors are
 * left out: rate limits/quota (429), overload/outages (502/503/504/529), timeouts, network drops,
 * and context-window overflows. File: data/error-log.json (newest 100).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/error-log.json');
const arg = process.argv[2] || '10';
if (arg === '--clear') {
  fs.rmSync(file, { force: true });
  console.log('\nError log cleared.\n');
  process.exit(0);
}
let entries = [];
try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
if (!Array.isArray(entries) || !entries.length) {
  console.log('\nNo unusual provider errors logged yet (data/error-log.json is empty).');
  console.log('If you expected some, check http://localhost:4000/health lists "error-log" (restart the gateway after updating).\n');
  process.exit(0);
}
const pick = entries.slice().reverse().slice(0, Number(arg) || 10);
for (const e of pick) {
  console.log(`\n=== ${e.timestamp}  ${e.group}${e.stagePlan ? ' (plan stage)' : ''}  ${e.provider} / ${e.model}${e.keyLabel ? `  [key: ${e.keyLabel}]` : ''}`);
  console.log(`HTTP ${e.status ?? '-'}  (${e.kind})`);
  console.log(`Provider said: ${String(e.error || '').replace(/\s+/g, ' ').slice(0, 1500)}`);
  if (e.capture) console.log(`What was sent: node scripts/show-captures.mjs ${e.capture.replace(/\.json$/, '')}   (data/captures/${e.capture})`);
}
console.log(`\n${entries.length} unusual error${entries.length === 1 ? '' : 's'} logged. Show more: node scripts/show-errors.mjs 30   Clear: node scripts/show-errors.mjs --clear\n`);
