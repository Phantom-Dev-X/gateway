import { spawn, execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

/** What the model gets back: the tail of the output is the useful part (errors, summaries). */
const MAX_RESULT_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Patterns for commands that can destroy work or compromise the machine. When "Always confirm
 * destructive actions" is on, these always show a Run once / Reject card, even with
 * auto-approve on. Each entry: [pattern, plain-language reason shown to the user].
 */
const RISKY: [RegExp, string][] = [
  [/\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive|-r\b|-R\b)/i, "Deletes files recursively"],
  [/\b(rmdir|rd)\s+\/s\b/i, "Deletes folders recursively"],
  [/\bdel\s+(\/[a-z]\s+)*\/[sq]/i, "Deletes files"],
  [/\bRemove-Item\b[^\n]*-Recurse/i, "Deletes files recursively"],
  [/\bgit\s+reset\s+--hard\b/i, "Discards uncommitted changes"],
  [/\bgit\s+clean\s+-[a-z]*[fdx]/i, "Deletes untracked files"],
  [/\bgit\s+push\b[^\n]*(--force\b|-f\b|--force-with-lease)/i, "Force-pushes and can overwrite remote history"],
  [/\bgit\s+(checkout|restore)\s+(--\s+)?\.(\s|$)/i, "Discards local changes"],
  [/\bgit\s+branch\s+-D\b/i, "Deletes a branch"],
  [/\bgit\s+stash\s+(drop|clear)\b/i, "Deletes stashed work"],
  [/\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n|]*\|\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell|iex|python)\b/i, "Downloads and runs a script"],
  [/\bsudo\b/i, "Runs with administrator rights"],
  [/\bchmod\s+(-R\s+)?777\b/i, "Makes files writable by everyone"],
  [/\bchown\s+-R\b/i, "Changes ownership recursively"],
  [/\b(mkfs|format|diskpart|fdisk|dd\s+if=)/i, "Can erase a disk"],
  [/\b(drop\s+(table|database|schema)|truncate\s+table)\b/i, "Deletes database data"],
  [/\b(npm|pnpm|yarn)\s+publish\b|\bvsce\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b/i, "Publishes a package"],
  [/\b(shutdown|reboot|halt|poweroff)\b/i, "Shuts down the machine"],
  [/\bkill(all)?\s+-9\b|\btaskkill\b[^\n]*\/f/i, "Force-kills processes"],
  [/>\s*\/dev\/sd[a-z]|:\(\)\s*\{\s*:\|:&\s*\};:/, "Can destroy the system"],
  [/\b(npx|pnpx|bunx)\s+-y\b/i, "Downloads and runs a package without asking"],
];

/** Plain-language reason a command is risky, or null when it looks safe. */
export function assessCommandRisk(command: string): string | null {
  const cmd = String(command || "");
  for (const [re, reason] of RISKY) if (re.test(cmd)) return reason;
  return null;
}

export interface ShellResult { ok: boolean; output: string; exitCode: number | null }

/**
 * Windows runs commands in Git Bash (bash.exe from Git for Windows), the way Claude Code's Bash tool
 * does: models write Linux-style commands (grep, head, ls, rm, 2>&1 | head -30), and Git Bash has
 * those tools, so they work the first time. Looked up like Claude Code: the default install folders,
 * then the git on PATH (its bin\bash.exe). Never WSL's System32\bash.exe, and never a git inside the
 * workspace or node_modules (a project could plant one). Falls back to cmd.exe when none is found.
 */
export function locateGitBash(o: { env: NodeJS.ProcessEnv; exists: (p: string) => boolean; gitOnPath: string[]; workspaceRoot?: string }): string | null {
  const w = path.win32;
  const env = o.env;
  const roots = [
    w.join(env.ProgramFiles || "C:\\Program Files", "Git"),
    w.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git"),
    ...(env.LOCALAPPDATA ? [w.join(env.LOCALAPPDATA, "Programs", "Git")] : []),
  ];
  const ws = o.workspaceRoot ? w.resolve(o.workspaceRoot).toLowerCase() + "\\" : "";
  for (const git of o.gitOnPath) {
    const full = w.resolve(git.trim());
    const lower = full.toLowerCase();
    if (!git.trim() || (ws && lower.startsWith(ws)) || /\\node_modules\\|\\\.?venv\\/i.test(lower)) continue;
    // ...\Git\cmd\git.exe, ...\Git\bin\git.exe or ...\Git\mingw64\bin\git.exe → ...\Git
    let dir = w.dirname(full);
    if (/\\mingw(32|64)\\bin$/i.test(dir)) dir = w.dirname(w.dirname(dir));
    else if (/\\(cmd|bin)$/i.test(dir)) dir = w.dirname(dir);
    roots.push(dir);
  }
  for (const root of roots) {
    const bash = w.join(root, "bin", "bash.exe");
    if (/\\system32\\/i.test(bash)) continue;
    if (o.exists(bash)) return bash;
  }
  return null;
}

let gitBash: string | null | undefined;
let gitBashRoot = "";
function windowsGitBash(workspaceRoot: string): string | null {
  if (gitBash !== undefined && gitBashRoot === workspaceRoot) return gitBash;
  let gitOnPath: string[] = [];
  try { gitOnPath = execFileSync("where", ["git"], { encoding: "utf8", timeout: 3000, windowsHide: true }).split(/\r?\n/).filter(Boolean); } catch { /* git not on PATH */ }
  gitBashRoot = workspaceRoot;
  gitBash = locateGitBash({ env: process.env, exists: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }, gitOnPath, workspaceRoot });
  return gitBash;
}

/** The program that runs run_command, and its arguments. */
export function shellFor(command: string, workspaceRoot: string): { file: string; args: string[]; kind: "gitbash" | "cmd" | "bash" } {
  if (process.platform !== "win32") return { file: "/bin/bash", args: ["-c", command], kind: "bash" };
  const bash = windowsGitBash(workspaceRoot);
  return bash ? { file: bash, args: ["-c", command], kind: "gitbash" } : { file: "cmd.exe", args: ["/d", "/s", "/c", command], kind: "cmd" };
}

/** How the prompt describes the run_command shell to the model. */
export function shellDescription(workspaceRoot: string): string {
  const kind = shellFor("", workspaceRoot).kind;
  if (kind === "gitbash") return "bash (Git Bash on Windows): Linux-style commands work (grep, head, ls, cat, rm, mv, pipes); use forward slashes in paths";
  if (kind === "cmd") return "cmd.exe (Windows, no bash): grep, head, tail, ls, cat and rm do not exist here; use Kairo's search_files / list_files / read_file tools, or dir, findstr, type, del, move";
  return "/bin/bash";
}

/**
 * Run a command in the workspace and stream its output as it arrives.
 * Resolves (never rejects) with the exit code and the output tail for the model.
 */
export function runShell(
  command: string,
  opts: { cwd: string; signal?: AbortSignal; timeoutMs?: number; onOutput?: (chunk: string) => void }
): Promise<ShellResult> {
  return new Promise((resolve) => {
    if (!command.trim()) return resolve({ ok: false, output: "command required", exitCode: null });
    const isWin = process.platform === "win32";
    const shell = shellFor(command, opts.cwd);
    const child = spawn(shell.file, shell.args, {
      cwd: opts.cwd,
      // CHERE_INVOKING keeps Git Bash in the workspace folder instead of switching to the home folder.
      env: { ...process.env, FORCE_COLOR: "0", CI: process.env.CI ?? "1", ...(shell.kind === "gitbash" ? { CHERE_INVOKING: "1" } : {}) },
      windowsHide: true,
    });
    let tail = "";
    let timedOut = false;
    let finished = false;
    const push = (buf: Buffer | string) => {
      const text = String(buf).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      if (!text) return;
      tail = (tail + text).slice(-MAX_RESULT_CHARS * 2);
      opts.onOutput?.(text);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    const kill = () => { try { child.kill(isWin ? undefined : "SIGTERM"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; push(`\n[Stopped: timed out after ${Math.round((opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s]\n`); kill(); }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const onAbort = () => { push("\n[Stopped by user]\n"); kill(); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (code: number | null, err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) push(`\n${err.message}\n`);
      let out = tail.trim() ? tail : "(no output)";
      if (out.length > MAX_RESULT_CHARS) out = "…" + out.slice(-MAX_RESULT_CHARS);
      out += `\n[exit code: ${code ?? "none"}]`;
      resolve({ ok: !err && !timedOut && code === 0, output: out, exitCode: code });
    };
    child.on("error", (err) => done(null, err));
    child.on("close", (code) => done(code));
  });
}

/**
 * Plan mode: commands may run, but only ones that look at things (git status/log/diff, tests,
 * type checks, listings, versions). Commands that change files, git state or installed packages
 * are refused with a reason — the model should put them in the plan instead. `npm run X` (and
 * pnpm/yarn/bun) is checked against what script X actually runs, so `npm run git`
 * (`git reset --hard && git pull`) is refused too. Exported for tests.
 */
const PLAN_BLOCKED: [RegExp, string][] = [
  [/\bgit\s+(?:-c\s+\S+\s+)*(add|commit|rm|mv|reset|checkout|switch|restore|merge|rebase|pull|push|stash|clean|cherry-pick|revert|apply|am|init|clone|gc|prune|update-index|filter-branch|filter-repo|submodule|worktree|notes|replace)\b/i, "changes git state"],
  [/\bgit\s+branch\s+(?:\S+\s+)*-(?:[dDmMcC]|-delete|-move|-copy|-set-upstream-to|-unset-upstream)\b/i, "changes branches"],
  [/\bgit\s+tag\s+(?!-l\b|--list\b|-n\b|--contains\b|--points-at\b)[^-\s]/i, "creates a tag"],
  [/\bgit\s+config\s+(?!(?:--get|--get-all|--get-regexp|-l|--list)\b)(?:--\S+\s+)*[\w.-]+\s+\S/i, "changes git config"],
  [/(?:^|[;&|]\s*|\bsudo\s+)(rm|rmdir|del|erase|rd|mv|move|ren|rename|cp|copy|xcopy|robocopy|mkdir|md|touch|chmod|chown|chgrp|ln|truncate|shred|dd|mkfs|format)\b/i, "changes files"],
  [/\b(Remove-Item|New-Item|Set-Content|Add-Content|Clear-Content|Out-File|Copy-Item|Move-Item|Rename-Item|Set-ItemProperty)\b/i, "changes files"],
  [/\b(sed|perl)\s+(?:-\S+\s+)*-i\b|\bsed\s+-[a-z]*i/i, "edits files in place"],
  [/\|\s*tee\b|\btee\s+(?:-a\s+)?[^\s|]/i, "writes files"],
  [/\b(npm|pnpm|yarn|bun)\s+(install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|link|unlink|publish|unpublish|init|create|dedupe|prune|rebuild|version|pack|patch)\b/i, "changes installed packages or the project"],
  [/\b(pip3?|pipx|poetry|uv|conda|gem|cargo|go|composer|dotnet|brew|apt(?:-get)?|choco|winget|scoop)\s+(install|uninstall|add|remove|update|upgrade|get|new|init)\b/i, "installs or changes packages"],
  [/\bfind\b[^\n]*\s-(?:delete|exec|execdir|ok)\b/i, "can change files"],
  [/\bxargs\s+(?:-\S+\s+)*(?:rm|mv|cp|chmod|chown|sed)\b/i, "changes files"],
  [/\b(shutdown|reboot|kill|killall|pkill|taskkill|Stop-Process)\b/i, "stops processes or the machine"],
  [/\b(curl|wget)\b[^\n]*\s(-o|-O|--output)\b/i, "downloads into files"],
];

function stripQuoted(cmd: string): string {
  return cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
}

export function planModeCommandBlock(command: string, scripts?: Record<string, string>, depth = 0): string | null {
  const cmd = String(command || "").trim();
  if (!cmd) return null;
  const bare = stripQuoted(cmd);
  // Output redirection into a file (2>&1, >/dev/null and >nul are fine).
  const redirect = bare.replace(/\d?>&\d/g, "").replace(/\d?>>?\s*(?:\/dev\/null|nul)\b/gi, "");
  if (/>/.test(redirect)) return "writes output into a file";
  for (const [re, reason] of PLAN_BLOCKED) if (re.test(bare)) return reason;
  // Package scripts: check what the script runs (one level of nesting is plenty).
  if (scripts && depth < 2) {
    const re = /\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+|run\s+)?([\w:.-]+)/gi;
    for (const m of bare.matchAll(re)) {
      const name = m[1] === "test" || m[1] === "t" ? "test" : m[1];
      const body = scripts[name];
      if (typeof body === "string") {
        const inner = planModeCommandBlock(body, scripts, depth + 1);
        if (inner) return `its "${name}" script (${body.slice(0, 80)}) ${inner}`;
      }
    }
  }
  return null;
}

/**
 * Commands that only look at things, so Plan mode runs them under the normal terminal settings.
 * Every segment of a chain (&&, ||, ;, |) must be one of these. Anything else that is not
 * refused (scripts, tests, `node x.js`) can run arbitrary code, so Plan mode always asks first.
 */
const INSPECT_PROGRAMS = new Set(["ls", "dir", "cat", "type", "head", "tail", "wc", "grep", "rg", "findstr", "find", "tree", "pwd", "echo", "which", "where", "whoami", "stat", "file", "du", "df", "date", "uname", "sort", "uniq", "cut", "jq", "Get-ChildItem", "Get-Content", "Select-String", "Get-Location", "gci", "gc", "sls"]);
const GIT_INSPECT = new Set(["status", "log", "diff", "show", "ls-files", "ls-tree", "check-ignore", "branch", "blame", "rev-parse", "describe", "shortlog", "grep", "tag", "config", "reflog", "cat-file", "count-objects", "version", "help", "rev-list", "name-rev", "merge-base"]);

function isInspection(segment: string): boolean {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const prog = words[0].replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat)$/i, "");
  if (words.length === 2 && /^(--version|-v|-V|version)$/.test(words[1])) return true;
  if (prog === "git") {
    const sub = words.slice(1).find((w, i, a) => !w.startsWith("-") && a[i - 1] !== "-c" && a[i - 1] !== "-C");
    // (remote is not here: remote URLs can contain tokens, so `git remote -v` asks first.)
    return !!sub && GIT_INSPECT.has(sub);
  }
  if (prog === "tsc" || (prog === "npx" && words[1] === "tsc")) return words.includes("--noEmit");
  if (prog === "node" && (words[1] === "--check" || words[1] === "-c")) return true;
  if ((prog === "npm" || prog === "pnpm" || prog === "yarn") && /^(ls|list|outdated|view|info|why|explain|config)$/.test(words[1] || "") && !(words[1] === "config" && !/^(get|list|ls)$/.test(words[2] || ""))) return true;
  return INSPECT_PROGRAMS.has(prog);
}

export type PlanCommandCheck = { action: "run" } | { action: "ask"; reason: string } | { action: "block"; reason: string };

/** Plan mode: run (inspection only), ask (could run arbitrary code), or block (changes things). */
export function planModeCommandCheck(command: string, scripts?: Record<string, string>): PlanCommandCheck {
  const blocked = planModeCommandBlock(command, scripts);
  if (blocked) return { action: "block", reason: blocked };
  const segments = stripQuoted(String(command || "")).replace(/\d?>&\d|\d?>>?\s*(?:\/dev\/null|nul)\b/gi, "").split(/&&|\|\||;|\|/);
  if (segments.every(isInspection)) return { action: "run" };
  return { action: "ask", reason: "Plan mode: this command runs code that could change files, so it needs your OK" };
}
