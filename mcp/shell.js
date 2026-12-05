// The MCP run_command shell. On Windows: Git Bash (bash.exe from Git for Windows), found the way
// Claude Code finds it; PowerShell when Git Bash is not installed. Elsewhere: /bin/bash.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Git Bash lookup: default install folders, then the git on PATH. Never WSL's System32 bash or a git under node_modules/.venv. */
export function locateGitBash({ env = process.env, exists = isFile, gitOnPath = [] } = {}) {
  const w = path.win32;
  const roots = [
    w.join(env.ProgramFiles || 'C:\\Program Files', 'Git'),
    w.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git'),
    ...(env.LOCALAPPDATA ? [w.join(env.LOCALAPPDATA, 'Programs', 'Git')] : [])
  ];
  for (const git of gitOnPath) {
    const full = w.resolve(String(git).trim());
    if (!String(git).trim() || /\\node_modules\\|\\\.?venv\\/i.test(full)) continue;
    let dir = w.dirname(full);
    if (/\\mingw(32|64)\\bin$/i.test(dir)) dir = w.dirname(w.dirname(dir));
    else if (/\\(cmd|bin)$/i.test(dir)) dir = w.dirname(dir);
    roots.push(dir);
  }
  for (const root of roots) {
    const bash = w.join(root, 'bin', 'bash.exe');
    if (/\\system32\\/i.test(bash)) continue;
    if (exists(bash)) return bash;
  }
  return null;
}

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

let cached;
function gitBash() {
  if (cached !== undefined) return cached;
  let gitOnPath = [];
  try { gitOnPath = execFileSync('where', ['git'], { encoding: 'utf8', timeout: 3000, windowsHide: true }).split(/\r?\n/).filter(Boolean); } catch { /* no git on PATH */ }
  cached = locateGitBash({ gitOnPath });
  return cached;
}

/** { file, args, env, kind } for spawning `command`. */
export function shellFor(command, platform = process.platform) {
  if (platform !== 'win32') return { file: '/bin/bash', args: ['-c', command], env: process.env, kind: 'bash' };
  const bash = gitBash();
  if (bash) {
    // CHERE_INVOKING: stay in cwd. MSYS_NO_PATHCONV: leave Windows-style switches such as findstr /V or
    // taskkill /F alone instead of turning them into paths (V:/, F:/).
    return { file: bash, args: ['-c', command], env: { ...process.env, CHERE_INVOKING: '1', MSYS_NO_PATHCONV: '1' }, kind: 'gitbash' };
  }
  return { file: 'powershell.exe', args: ['-NoProfile', '-Command', command], env: process.env, kind: 'powershell' };
}

/** The run_command tool description for the shell that will really run. */
export function runCommandDescription(platform = process.platform) {
  const kind = shellFor('', platform).kind;
  const shell = kind === 'gitbash'
    ? 'bash (Git Bash on Windows: Linux commands such as ls, cat, grep, head, rm, mv and pipes work; use forward slashes in paths)'
    : kind === 'powershell' ? 'Windows PowerShell (Git Bash is not installed)' : 'bash';
  return `Execute a shell command in a project directory (e.g. npm install, npm run build, git status). Shell: ${shell}. Set background=true for long-running dev servers like "npm run dev" (Vite) to capture the startup localhost URL without hanging.`;
}
