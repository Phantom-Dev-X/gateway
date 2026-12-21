// The system prompt tells the model today's date. It used to be the UTC date, so anyone east of
// Greenwich was told the wrong day (UTC+8: the first eight hours of every day).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const esbuild = require('esbuild');

const bundle = esbuild.buildSync({
  entryPoints: [path.resolve('src/agent/prompts.ts')],
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'],
}).outputFiles[0].text;

/** Ask a child process in another timezone what the module says the date is. */
function localDateIn(tz, iso) {
  const script = `
    const Module = require("node:module");
    const old = Module._load;
    Module._load = (r, p, i) => (r === "vscode" ? { workspace: { workspaceFolders: [] }, env: {} } : old.call(0, r, p, i));
    const m = new Module(${JSON.stringify(path.resolve('tests/prompt-date-bundle.cjs'))});
    m.filename = ${JSON.stringify(path.resolve('tests/prompt-date-bundle.cjs'))};
    m.paths = module.paths;
    m._compile(${JSON.stringify(bundle)}, m.filename);
    process.stdout.write(m.exports.localDate(new Date(${JSON.stringify(iso)})));
  `;
  return execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
}

test('the date in the prompt is the local date, not the UTC one', () => {
  // 20:00 UTC is already the 21st in Tokyo and still the 20th in Lagos/UTC.
  assert.equal(Date.prototype.toISOString.call(new Date('2026-12-20T20:00:00Z')), '2026-12-20T20:00:00.000Z');
  assert.equal(localDateIn('Asia/Tokyo', '2026-12-20T20:00:00Z'), '2026-12-21');
  assert.equal(localDateIn('Africa/Lagos', '2026-12-20T20:00:00Z'), '2026-12-20');
  assert.equal(localDateIn('UTC', '2026-12-20T20:00:00Z'), '2026-12-20');
  // Just after local midnight in Lagos (23:30 UTC on the 20th is 00:30 on the 21st).
  assert.equal(localDateIn('Africa/Lagos', '2026-12-20T23:30:00Z'), '2026-12-21');
});

test('dates and months are zero-padded', () => {
  assert.equal(localDateIn('UTC', '2026-01-05T12:00:00Z'), '2026-01-05');
  assert.equal(localDateIn('UTC', '2026-11-30T12:00:00Z'), '2026-11-30');
});
