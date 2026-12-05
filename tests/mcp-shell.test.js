import test from 'node:test';
import assert from 'node:assert/strict';
import { locateGitBash, shellFor, runCommandDescription } from '../mcp/shell.js';

const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
const only = (...files) => (p) => files.map(f => f.toLowerCase()).includes(String(p).toLowerCase());

test('MCP run_command: Git Bash is found in the default folders or next to the git on PATH, never WSL or node_modules', () => {
  assert.equal(locateGitBash({ env, exists: only('C:\\Program Files\\Git\\bin\\bash.exe') }), 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.equal(locateGitBash({ env, exists: only('D:\\Tools\\Git\\bin\\bash.exe'), gitOnPath: ['D:\\Tools\\Git\\cmd\\git.exe'] }), 'D:\\Tools\\Git\\bin\\bash.exe');
  assert.equal(locateGitBash({ env, exists: only('D:\\Tools\\Git\\bin\\bash.exe'), gitOnPath: ['D:\\Tools\\Git\\mingw64\\bin\\git.exe'] }), 'D:\\Tools\\Git\\bin\\bash.exe');
  assert.equal(locateGitBash({ env, exists: () => false }), null);
  assert.equal(locateGitBash({ env, exists: only('C:\\x\\node_modules\\Git\\bin\\bash.exe'), gitOnPath: ['C:\\x\\node_modules\\Git\\cmd\\git.exe'] }), null);
  assert.equal(locateGitBash({ env, exists: only('C:\\Windows\\System32\\bin\\bash.exe'), gitOnPath: ['C:\\Windows\\System32\\git.exe'] }), null);
});

test('MCP run_command: bash off Windows, and the tool description names the real shell', () => {
  assert.deepEqual(shellFor('echo hi', 'linux').args, ['-c', 'echo hi']);
  assert.equal(shellFor('echo hi', 'linux').file, '/bin/bash');
  assert.match(runCommandDescription('linux'), /Shell: bash\./);
});
