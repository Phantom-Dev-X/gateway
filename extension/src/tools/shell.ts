import { spawn, execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { modelOutput } from "./outputStore";

/** The most output kept for read_output (characters; older output is dropped from the start). */
const MAX_KEPT_CHARS = 4_000_000;
const DEFAULT_TIMEOUT_MS = 600_000;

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

export interface ShellResult { ok: boolean; output: string; exitCode: number | null; userStopped?: boolean; timedOut?: boolean }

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

/**
 * Windows programs that take "/X" switches (taskkill /F, findstr /V, robocopy /E…). Git Bash turns an
 * argument like /F into a path (F:/) for Windows programs, so for these commands path conversion is
 * switched off. Everything else keeps Git Bash's normal conversion, which tools installed as
 * Linux-style scripts need (pnpm, yarn, npx from Program Files: "/c/Program Files/…" → "C:\Program Files\…").
 */
const WIN_SWITCH_TOOLS = new Set(["taskkill", "tasklist", "findstr", "where", "sc", "reg", "icacls", "netstat", "ipconfig", "schtasks", "wmic", "robocopy", "xcopy", "cmd", "attrib", "certutil", "netsh", "shutdown", "systeminfo", "powercfg", "msiexec", "wevtutil", "bcdedit", "choice", "timeout", "fc", "takeown", "cipher", "forfiles", "setx", "runas", "subst", "mklink", "dir", "copy", "del", "move", "type"]);
export function usesWindowsSwitches(command: string): boolean {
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

/** The environment for a command: Git Bash stays in the folder; path conversion is off only for /X switches. */
export function gitBashEnv(base: NodeJS.ProcessEnv, kind: string, command: string): NodeJS.ProcessEnv {
  if (kind !== "gitbash") return base;
  const env: NodeJS.ProcessEnv = { ...base, CHERE_INVOKING: "1" };
  // An inherited setting (e.g. from the user's own shell) would break pnpm/npx in the same way.
  delete env.MSYS_NO_PATHCONV; delete env.MSYS2_ARG_CONV_EXCL;
  if (usesWindowsSwitches(command)) env.MSYS_NO_PATHCONV = "1";
  return env;
}

/** A standalone pnpm build uses the native Windows launcher, not Git Bash's pnpm shell shim. */
export function windowsPnpmBuild(command: string): boolean {
  return /^[ \t]*pnpm[ \t]+run[ \t]+build[ \t]*$/i.test(command);
}

/** The program that runs run_command, and its arguments. */
export function shellFor(command: string, workspaceRoot: string): { file: string; args: string[]; kind: "gitbash" | "cmd" | "bash"; verbatim?: boolean } {
  if (process.platform !== "win32") return { file: "/bin/bash", args: ["-c", command], kind: "bash" };
  if (windowsPnpmBuild(command)) return { file: "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], kind: "cmd", verbatim: true };
  const bash = windowsGitBash(workspaceRoot);
  if (bash) return { file: bash, args: ["-c", command], kind: "gitbash" };
  // cmd.exe does not understand the \" escaping Node adds around arguments: `findstr /V "a b"` arrived as
  // findstr /V \"a b\" ("FINDSTR: Cannot open b"). Pass the line verbatim; /s strips the outer quotes.
  return { file: "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], kind: "cmd", verbatim: true };
}

/** How the prompt describes the run_command shell to the model. */
export function shellDescription(workspaceRoot: string): string {
  const kind = shellFor("", workspaceRoot).kind;
  if (kind === "gitbash") return "bash (Git Bash on Windows): Linux commands (rm, mv, head, pipes) work; use / in paths. A standalone pnpm run build uses cmd.exe and the native Windows pnpm launcher.";
  if (kind === "cmd") return "cmd.exe (Windows, Git Bash not installed): head, tail, grep, rm and mv do not exist here; use del / move, and Kairo's search_files / list_files / read_file to look at files";
  return "/bin/bash";
}

/**
 * Run a command in the workspace and stream its output as it arrives.
 * Resolves (never rejects) with the exit code and what the model sees: short output in full, long
 * output as its last lines plus a header (size, lines that mention errors, the id of the saved full
 * output for read_output).
 */
/** Running commands by id (the tool call id), so one command can be stopped on its own. */
const shellRuns = new Map<string, Set<(user: boolean) => void>>();

/** Stop one running command by its id (the tool call id). True when something was stopped. */
export function stopShellRun(id: string): boolean {
  const killers = shellRuns.get(id);
  if (!killers || !killers.size) return false;
  for (const kill of [...killers]) kill(true);
  return true;
}

/** Stop every running command (the global Stop button). */
export function stopAllShellRuns(): void {
  for (const id of [...shellRuns.keys()]) stopShellRun(id);
}

/**
 * Run a command in the workspace and stream its output as it arrives.
 * Resolves (never rejects) with the exit code and what the model sees: short output in full, long
 * output as its last lines plus a header (size, lines that mention errors, the id of the saved full
 * output for read_output). Stopping kills the whole process tree, output stops arriving at once,
 * and the result resolves promptly even when orphaned processes would hold the output pipes open.
 */
export function runShell(
  command: string,
  opts: { cwd: string; signal?: AbortSignal; timeoutMs?: number; onOutput?: (chunk: string) => void; id?: string }
): Promise<ShellResult> {
  return new Promise((resolve) => {
    if (!command.trim()) return resolve({ ok: false, output: "command required", exitCode: null });
    const isWin = process.platform === "win32";
    const shell = shellFor(command, opts.cwd);
    const child = spawn(shell.file, shell.args, {
      cwd: opts.cwd,
      windowsVerbatimArguments: !!shell.verbatim,
      // CHERE_INVOKING keeps Git Bash in the workspace folder instead of switching to the home folder.
      env: gitBashEnv({ ...process.env, FORCE_COLOR: "0", CI: process.env.CI ?? "1" }, shell.kind, command),
      windowsHide: true,
      // Its own process group on POSIX so a stop kills the whole tree, not only the shell wrapper
      // (bash does not forward signals; children used to keep running and streaming output).
      detached: !isWin,
    });
    let all = ""; let dropped = 0;
    let timedOut = false;
    let userStopped = false;
    let stopped = false;
    let finished = false;
    const emit = (text: string) => {
      if (!text) return;
      all += text;
      if (all.length > MAX_KEPT_CHARS * 1.25) { const cut = all.length - MAX_KEPT_CHARS; dropped += cut; all = all.slice(cut); }
      opts.onOutput?.(text);
    };
    const push = (buf: Buffer | string) => {
      if (finished || stopped) return; // nothing may arrive after a stop
      emit(String(buf).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""));
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    const killTree = (hard: boolean) => {
      try {
        // spawn may fail before the child has a pid; in that case only its handle can be signalled.
        if (child.pid === undefined) { try { child.kill(hard ? "SIGKILL" : "SIGTERM"); } catch { /* already gone */ } return; }
        if (isWin) {
          try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }); } catch { try { child.kill(); } catch { /* already gone */ } }
        } else {
          try { process.kill(-child.pid, hard ? "SIGKILL" : "SIGTERM"); } catch { try { child.kill(hard ? "SIGKILL" : "SIGTERM"); } catch { /* already gone */ } }
        }
      } catch { /* already gone */ }
    };
    let escalateTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    const stop = (byUser: boolean) => {
      if (finished || stopped) return;
      if (byUser) userStopped = true; else timedOut = true;
      emit(byUser ? "\n[Stopped by user]\n" : `\n[Stopped: timed out after ${Math.round((opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s]\n`);
      stopped = true;
      killTree(false);
      // Orphaned grandchildren can keep the output pipes open after the kill: escalate to a
      // hard kill and resolve regardless, so Stop never leaves the run hanging.
      escalateTimer = setTimeout(() => {
        killTree(true);
        forceTimer = setTimeout(() => done(null), 500);
      }, 1500);
    };
    const killer = (user: boolean) => stop(user);
    if (opts.id) {
      let set = shellRuns.get(opts.id);
      if (!set) shellRuns.set(opts.id, set = new Set());
      set.add(killer);
    }
    const timer = setTimeout(() => stop(false), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const onAbort = () => stop(true);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (code: number | null, err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (escalateTimer) clearTimeout(escalateTimer);
      if (forceTimer) clearTimeout(forceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (opts.id) {
        const set = shellRuns.get(opts.id);
        if (set) { set.delete(killer); if (!set.size) shellRuns.delete(opts.id); }
      }
      if (err) emit(`\n${err.message}\n`);
      const full = dropped ? `[The first ${dropped} characters of this output were not kept.]\n${all}` : all;
      resolve({ ok: !err && !timedOut && !userStopped && code === 0, output: modelOutput(full, code), exitCode: code, ...(userStopped ? { userStopped: true } : {}), ...(timedOut ? { timedOut: true } : {}) });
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

/** Split a command line into words, honouring quotes, and the top-level operators && || ; | and newlines. */
function shellTokens(command: string): string[] {
  const out: string[] = [];
  let cur = ""; let quote = ""; let has = false;
  const push = () => { if (has) out.push(cur); cur = ""; has = false; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) { if (c === quote) quote = ""; else if (c === "\\" && quote === "\"" && i + 1 < command.length) cur += command[++i]; else cur += c; continue; }
    if (c === "'" || c === "\"") { quote = c; has = true; continue; }
    if (c === "\\" && i + 1 < command.length) { cur += command[++i]; has = true; continue; }
    if (/\s/.test(c) && c !== "\n") { push(); continue; }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") { push(); out.push(two); i++; continue; }
    if (c === ";" || c === "|" || c === "\n") { push(); out.push(c === "\n" ? ";" : c); continue; }
    cur += c; has = true;
  }
  push();
  return out;
}

const SEARCH_CMDS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "findstr"]);
const LIST_CMDS = new Set(["ls", "dir", "tree", "find"]);
const READ_CMDS = new Set(["cat", "head", "tail"]);
const OPERATORS = new Set(["&&", "||", ";", "|"]);
const j = (o: object) => JSON.stringify(o);

/**
 * Plain searching, listing and reading in the shell (grep, rg, ls, cat, find…) is not run: Kairo's own
 * tools do it faster, from the code index, and without an approval card. Returns the message for the
 * model (naming the tool call to use instead), or null when the command runs normally. Only the first
 * program of each pipeline counts, so `npx tsc 2>&1 | grep error` or `npm test | head` still run;
 * `find … -exec/-delete`, `cat > file` / heredocs, and output written to a file are not plain reads.
 */
export function searchCommandRedirect(command: string, opts?: { stage?: boolean }): string | null {
  const toks = shellTokens(String(command || ""));
  const suggestions: string[] = [];
  let atStart = true;
  let seg: string[] = [];
  let base = ""; // folder from an earlier `cd X &&`
  const inBase = (p: string) => { const q = p.replace(/\\/g, "/").replace(/\/$/, ""); return base && q && !/^([a-zA-Z]:)?\//.test(q) ? `${base}/${q}`.replace(/\/\.$/, "") : q || base; };
  const flush = (startOfPipeline: boolean) => {
    const words = seg; seg = [];
    if (!startOfPipeline || !words.length) return;
    if ((words[0] === "cd" || words[0] === "pushd") && words.length <= 3) { const d = words.filter(w => w !== "/d")[1] || ""; base = d && d !== "." ? inBase(d) : base; return; }
    let k = 0;
    while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) k++; // FOO=bar grep …
    if (words[k] === "sudo" || words[k] === "command") k++;
    const prog = (words[k] || "").replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
    const args = words.slice(k + 1);
    if (!SEARCH_CMDS.has(prog) && !LIST_CMDS.has(prog) && !READ_CMDS.has(prog)) return;
    // Writes to a file, deletes or runs something: not a plain read.
    if (args.some(a => /^\d?>>?/.test(a) && !/^(2>&1|>&2|1>&2|\d?>>?\/dev\/null|\d?>>?nul)$/i.test(a) || /^<</.test(a))) return;
    if (prog === "find" && args.some(a => /^-(exec|execdir|ok|delete|fprint\w*)$/.test(a))) return;
    if (prog === "cat" && args.some(a => a === "-" )) return;
    // Words that are flags, or values of flags that take one (grep -A 3, rg -g '*.ts', head -n 20), are not paths.
    const VALUE_FLAGS = READ_CMDS.has(prog) ? /^(-n|-c|--lines|--bytes)$/ : /^(-[ABCmefgtT]|--(regexp|file|glob|type|type-not|max-count|context|before-context|after-context|lines|include|exclude))$/;
    const plain: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (VALUE_FLAGS.test(a)) { i++; continue; }
      if (a.startsWith("-") || /^\d?>/.test(a) || ((prog === "dir" || prog === "findstr" || prog === "tree") && /^\/[a-zA-Z:]+$/.test(a))) continue;
      plain.push(a);
    }
    const flagValue = (re: RegExp) => { const i = args.findIndex(a => re.test(a)); if (i < 0) return undefined; const m = /=(.*)$/.exec(args[i]); return m ? m[1] : args[i + 1]; };
    if (SEARCH_CMDS.has(prog)) {
      const eIdx = args.findIndex(a => a === "-e" || a === "--regexp");
      const query = eIdx >= 0 ? args[eIdx + 1] : plain[0];
      const where = inBase((eIdx >= 0 ? plain : plain.slice(1)).filter(p => p !== ".")[0] || "");
      const call: any = { query: query || "text to find" };
      if (where) call.dir = where;
      const glob = flagValue(/^(--include(=.*)?|-g|--glob(=.*)?)$/);
      if (glob) call.glob = glob;
      if (args.some(a => /^-[a-zA-Z]*[EP]/.test(a) || a === "--regexp") || prog === "rg" && /[\\()[\]|+*?^$]/.test(query || "")) call.regex = true;
      args.forEach((a, i) => {
        const v = Number(args[i + 1]);
        if (!/^-[ABC]$/.test(a) || !Number.isInteger(v)) return;
        if (a !== "-A") call.before = v;
        if (a !== "-B") call.after = v;
      });
      suggestions.push(opts?.stage ? `${prog} → not needed: the plan already quotes the code` : `${prog} → search_files ${j(call)}`);
    } else if (LIST_CMDS.has(prog)) {
      let dir = plain.find(p => p !== "." && !/[*?]/.test(p)) || "";
      if (prog === "find") dir = (args[0] && !args[0].startsWith("-") && args[0] !== "." ? args[0] : "");
      dir = inBase(dir);
      const call: any = {}; if (dir) call.dir = dir;
      if (prog === "tree" || prog === "find" || args.some(a => /^-[a-zA-Z]*R/.test(a) || /^\/s$/i.test(a))) call.depth = 4;
      suggestions.push(opts?.stage ? `${prog} → not needed: the plan lists the files` : `${prog} → list_files ${j(call)}${prog === "find" ? " (to find a definition: find_symbol; text inside files: search_files with glob)" : ""}`);
    } else {
      const files = plain.filter(p => !/^\d+$/.test(p)).map(inBase);
      const n = (() => { const i = args.findIndex(a => a === "-n"); const v = i >= 0 ? args[i + 1] : (args.find(a => /^-\d+$/.test(a)) || "").slice(1); return /^\d+$/.test(v || "") ? Number(v) : undefined; })();
      const call: any = files.length > 1 ? { files: files.slice(0, 10).map(path => ({ path })) } : { path: files[0] || "path/to/file" };
      if (prog === "head" && n && files.length <= 1) { call.start_line = 1; call.end_line = n; }
      suggestions.push(`${prog} → read_file ${j(call)}${prog === "tail" ? " (it reports the line count; then read the last range)" : ""}`);
    }
  };
  for (const t of toks) {
    if (OPERATORS.has(t)) { flush(atStart); atStart = t !== "|"; continue; }
    seg.push(t);
  }
  flush(atStart);
  if (!suggestions.length) return null;
  // Looking through a library for a name: package_exports answers in one call.
  const lib = /node_modules[\\/]+((?:@[\w.-]+[\\/]+)?[\w.-]+)/.exec(String(command || ""));
  const libHint = lib && !opts?.stage ? ` To see which names ${lib[1].replace(/\\/g, "/")} exports: package_exports ${j({ package: lib[1].replace(/\\/g, "/") })}.` : "";
  const head = `Not run: searching, listing and reading files go through Kairo's own tools, not the shell (they are faster, use the code index and need no approval). Use instead: ${suggestions.join("; ")}.${libHint}`;
  const tail = opts?.stage
    ? " If the plan's operations cannot be applied as written, read_file this stage's file once, or end with BLOCKED: <reason>."
    : " run_command is for builds, tests, type checks, git and package managers; piping their output (e.g. `npx tsc 2>&1 | grep error`) is fine. If this command also did something else, run that part on its own.";
  return head + tail;
}
