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

test('Git Bash path conversion stays on (pnpm/npx shims) and is off only for Windows /X switch commands', async () => {
  const { usesWindowsSwitches, gitBashEnv } = await import('../mcp/shell.js');
  for (const c of ['pnpm run build', 'npx tsc --noEmit', 'yarn build', 'npm run dev -- --port 3000', 'node /c/tools/x.js', 'git log --oneline', 'cd /c/Users/me && pnpm test', 'grep -c foo out.txt'])
    assert.equal(usesWindowsSwitches(c), false, c);
  for (const c of ['taskkill /F /PID 1234', 'tasklist /FI "IMAGENAME eq node.exe"', 'netstat -ano | findstr /R ":3000"', 'npm run build && taskkill /IM node.exe /F', 'robocopy src dst /E', 'C:/Windows/System32/taskkill.exe /F /PID 9', 'where /R . package.json', 'cmd /c dir'])
    assert.equal(usesWindowsSwitches(c), true, c);
  const env = gitBashEnv({ PATH: 'x', MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' }, 'pnpm run build');
  assert.equal(env.MSYS_NO_PATHCONV, undefined, 'an inherited setting is removed too');
  assert.equal(env.MSYS2_ARG_CONV_EXCL, undefined);
  assert.equal(env.CHERE_INVOKING, '1');
  assert.equal(env.PATH, 'x');
  assert.equal(gitBashEnv({}, 'taskkill /F /PID 1').MSYS_NO_PATHCONV, '1');
});
