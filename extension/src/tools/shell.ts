import { spawn } from "child_process";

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
    const child = spawn(isWin ? "cmd.exe" : "/bin/bash", isWin ? ["/d", "/s", "/c", command] : ["-c", command], {
      cwd: opts.cwd,
      env: { ...process.env, FORCE_COLOR: "0", CI: process.env.CI ?? "1" },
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
