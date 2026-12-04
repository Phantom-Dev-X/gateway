import { execFile } from "child_process";
import type { ToolResult } from "./index";

/**
 * git_info: read-only git facts for the model, available in every mode (including Plan mode,
 * where run_command is disabled). Plans about git used to be guessed from the user's wording —
 * which files are tracked, ignored or committed — because the model had no way to check.
 *
 * Safety: git is started directly (no shell), only the fixed read-only subcommands below can run,
 * user-supplied refs/paths are validated and passed after "--", optional index locks are off
 * (GIT_OPTIONAL_LOCKS=0) so even `status` writes nothing, external diff/textconv drivers are off,
 * and `remote -v` is never run (remote URLs can contain tokens).
 */

export const GIT_ACTIONS = ["status", "tracked", "ignored", "log", "diff", "show", "branches"] as const;
export type GitAction = (typeof GIT_ACTIONS)[number];

const MAX_OUTPUT = 6000;
const REF = /^(?!-)[\w./~^@{}-]+(?:\.\.\.?[\w./~^@{}-]+)?$/;
const SHOW_REF = /^(?!-)[\w./~^@{}-]+(?::[\w./@ -]*)?$/;

export interface GitArgs { action?: string; paths?: unknown; ref?: string; limit?: number; staged?: boolean }

function cleanPaths(raw: unknown): string[] | string {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? raw.split(/[\n,]/) : [];
  const out: string[] = [];
  for (const p of list) {
    const s = String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
    if (!s) continue;
    if (s.startsWith("-") || s.startsWith("/") || /^[a-z]:/i.test(s) || s.split("/").includes("..") || s.includes("\0")) {
      return `Invalid path "${s}": use workspace-relative paths without "..".`;
    }
    out.push(s);
  }
  return out.slice(0, 50);
}

/** The git argument list for a request, or an error message. Exported for tests. */
export function buildGitArgs(args: GitArgs): { argv: string[] } | { error: string } {
  const action = String(args.action || "status").toLowerCase() as GitAction;
  if (!GIT_ACTIONS.includes(action)) return { error: `Unknown action "${args.action}". Use one of: ${GIT_ACTIONS.join(", ")}.` };
  const paths = cleanPaths(args.paths);
  if (typeof paths === "string") return { error: paths };
  const ref = String(args.ref ?? "").trim();
  const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
  const base = ["-c", "core.quotepath=off", "--no-pager"];
  switch (action) {
    case "status":
      return { argv: [...base, "status", "--porcelain=v1", "-b", "--untracked-files=all", ...(paths.length ? ["--", ...paths] : [])] };
    case "tracked":
      return { argv: [...base, "ls-files", "--", ...paths] };
    case "ignored":
      if (!paths.length) return { error: "ignored needs paths, e.g. {\"action\":\"ignored\",\"paths\":[\"data/mode.json\"]}." };
      return { argv: [...base, "check-ignore", "--no-index", "-v", "-n", "--", ...paths] };
    case "log":
      if (ref && !REF.test(ref)) return { error: `Invalid ref "${ref}".` };
      return { argv: [...base, "log", "--oneline", "--decorate", "--no-show-signature", "-n", String(limit), ...(ref ? [ref] : []), "--", ...paths] };
    case "diff":
      if (ref && !REF.test(ref)) return { error: `Invalid ref "${ref}".` };
      return { argv: [...base, "diff", "--no-ext-diff", "--no-textconv", "--stat", "--patch", ...(args.staged ? ["--cached"] : []), ...(ref ? [ref] : []), "--", ...paths] };
    case "show":
      if (!ref || !SHOW_REF.test(ref)) return { error: "show needs ref, e.g. \"HEAD\", \"abc123\" or \"HEAD:src/app.ts\"." };
      return { argv: [...base, "show", "--no-ext-diff", "--no-textconv", "--stat", "--no-show-signature", ref] };
    case "branches":
      return { argv: [...base, "branch", "-a", "-vv", "--no-color"] };
  }
}

/** Plain-language result for check-ignore output (one line per path). */
function describeIgnored(stdout: string): string {
  return stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [rule, file] = line.split("\t");
    const [source, lineNo, pattern] = rule.split(":");
    if (pattern?.startsWith("!")) return `${file}: NOT ignored (re-included by "${pattern}" at ${source}:${lineNo})`;
    return pattern ? `${file}: ignored (rule "${pattern}" at ${source}:${lineNo})` : `${file}: NOT ignored`;
  }).join("\n");
}

export function gitInfo(args: GitArgs, cwd: string, signal?: AbortSignal): Promise<ToolResult> {
  const built = buildGitArgs(args);
  if ("error" in built) return Promise.resolve({ ok: false, output: built.error });
  const action = String(args.action || "status").toLowerCase();
  return new Promise((resolve) => {
    execFile("git", built.argv, {
      cwd, timeout: 10_000, windowsHide: true, maxBuffer: 8 << 20, signal,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
    }, (err: any, stdout, stderr) => {
      let out = String(stdout || "");
      // check-ignore exits 1 when nothing is ignored; that is an answer, not a failure.
      if (err && !(action === "ignored" && err.code === 1)) {
        const msg = String(stderr || err.message || "git failed").trim();
        return resolve({ ok: false, output: /not a git repository/i.test(msg) ? "This workspace is not a git repository." : `git ${action} failed: ${msg.slice(0, 500)}` });
      }
      if (action === "ignored") out = describeIgnored(out) || "None of these paths are ignored.";
      if (action === "tracked" && !out.trim()) out = "No tracked files match (they are untracked or don't exist).";
      if (action === "status" && out.split(/\r?\n/).filter(Boolean).length <= 1) out += "\n(working tree clean)";
      if (out.length > MAX_OUTPUT) out = out.slice(0, MAX_OUTPUT) + `\n… (${out.length - MAX_OUTPUT} more characters; narrow it with paths or limit)`;
      resolve({ ok: true, output: out.trim() || "(no output)" });
    });
  });
}
