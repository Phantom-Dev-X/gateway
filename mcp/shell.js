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

/**
 * Windows programs that take "/X" switches (taskkill /F, findstr /V, robocopy /E…). Git Bash turns an
 * argument like /F into a path (F:/) for Windows programs, so for these commands path conversion is
 * switched off. Everything else keeps Git Bash's normal conversion, which tools installed as
 * Linux-style scripts need (pnpm, yarn, npx from Program Files: "/c/Program Files/…" → "C:\Program Files\…").
 */
const WIN_SWITCH_TOOLS = new Set(["taskkill", "tasklist", "findstr", "where", "sc", "reg", "icacls", "netstat", "ipconfig", "schtasks", "wmic", "robocopy", "xcopy", "cmd", "attrib", "certutil", "netsh", "shutdown", "systeminfo", "powercfg", "msiexec", "wevtutil", "bcdedit", "choice", "timeout", "fc", "takeown", "cipher", "forfiles", "setx", "runas", "subst", "mklink", "dir", "copy", "del", "move", "type"]);
export function usesWindowsSwitches(command) {
  const segments = String(command || "").split(/&&|\|\||[|;&\n]/);
  for (const seg of segments) {
    const words = seg.trim().split(/\s+/).filter(Boolean);
    let k = 0;
    while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) k++;
    const prog = (words[k] || "").replace(/^["']|["']$/g, "").replace(/^.*[\\/]/, "").replace(/\.(exe|com)$/i, "").toLowerCase();
    if (!WIN_SWITCH_TOOLS.has(prog)) continue;
    if (words.slice(k + 1).some((w) => /^["']?\/[A-Za-z?][A-Za-z0-9?:+-]*["']?$/.test(w))) return true;
  }
  return false;
}

/** Git Bash environment: stay in cwd; path conversion off only for commands with /X switches. */
export function gitBashEnv(base, command) {
  const env = { ...base, CHERE_INVOKING: '1' };
  delete env.MSYS_NO_PATHCONV; delete env.MSYS2_ARG_CONV_EXCL;
  if (usesWindowsSwitches(command)) env.MSYS_NO_PATHCONV = '1';
  return env;
}

/** { file, args, env, kind } for spawning `command`. */
export function shellFor(command, platform = process.platform) {
  if (platform !== 'win32') return { file: '/bin/bash', args: ['-c', command], env: process.env, kind: 'bash' };
  const bash = gitBash();
  if (bash) {
    return { file: bash, args: ['-c', command], env: gitBashEnv(process.env, command), kind: 'gitbash' };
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
