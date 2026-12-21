// A link in a model answer is untrusted text. Only real web links may reach the browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const opened = [];
const vscode = {
  env: { openExternal: async (uri) => { opened.push(String(uri && uri.toString ? uri.toString() : uri)); } },
  Uri: { parse: (s) => ({ toString: () => s, fsPath: s, scheme: String(s).split(':')[0] }) },
  window: { showInformationMessage: async () => undefined, showWarningMessage: async () => undefined },
  workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_k, d) => d }) },
};
const oldLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === 'vscode' ? vscode : oldLoad.call(this, request, parent, isMain); };

const bundle = esbuild.buildSync({ entryPoints: [path.resolve('src/host/messageRouter.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const m = new Module(path.resolve('tests/open-link-bundle.cjs'), module);
m.filename = path.resolve('tests/open-link-bundle.cjs'); m.paths = module.paths; m._compile(bundle, m.filename);
const { routeMessage } = m.exports;

function host() {
  const toasts = [];
  return { toasts, gateway: {}, post: (msg) => toasts.push(msg), chats: { current: () => ({}) } };
}

test('a web link from an answer opens in the real browser', async () => {
  const h = host();
  await routeMessage(h, { type: 'openLink', url: 'https://example.com/a?b=1' });
  assert.deepEqual(opened, ['https://example.com/a?b=1']);
  assert.equal(h.toasts.length, 0);
});

test('javascript:, command:, file: and garbage links are refused with a plain message', async () => {
  for (const bad of ['javascript:alert(1)', 'command:workbench.action.terminal.new', 'file:///etc/passwd', 'data:text/html,<b>x', 'not a url', '']) {
    const h = host();
    opened.length = 0;
    await routeMessage(h, { type: 'openLink', url: bad });
    assert.deepEqual(opened, [], `refused: ${bad}`);
    assert.equal(h.toasts[0]?.type, 'toast', `told the user: ${bad}`);
    assert.match(h.toasts[0].text, /not a web address/);
  }
});
