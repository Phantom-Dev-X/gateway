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
