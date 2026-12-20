/**
 * Worker sandboxes (Batch 5): a mirrored copy of the project where a worker's file
 * changes land without touching the real files. The manager reviews the sandbox
 * (worker_changes: diff), then accepts (applies the changed files to the project)
 * or rejects (discards). node_modules and .git are linked in so checks and tests
 * can run against the worker's state.
 */
import * as fs from "fs";
import * as path from "path";

/** Never copied into the sandbox (linked or irrelevant). */
const SKIP = new Set([
  "node_modules", ".git", ".kairo", "dist", "build", "out", ".next", ".nuxt", ".output",
  "coverage", "__pycache__", ".venv", ".tox", ".turbo", ".cache", ".mypy_cache",
  ".pytest_cache", ".ruff_cache", ".parcel-cache", ".svelte-kit", ".nox", ".arena",
]);

const MAX_FILES = 20000;

export interface WorkerSandbox {
  root: string;
  realRoot: string;
}

function copyTree(src: string, dst: string, budget: { files: number }) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (budget.files <= 0) return;
    if (SKIP.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      copyTree(s, d, budget);
    } else if (entry.isFile()) {
      budget.files--;
      fs.copyFileSync(s, d);
    }
  }
}

function linkOrSkip(realRoot: string, root: string, name: string) {
  const target = path.join(realRoot, name);
  const link = path.join(root, name);
  if (!fs.existsSync(target) || fs.existsSync(link)) return;
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  } catch { /* without node_modules the sandbox is still useful for file review */ }
}

/** Where a job's sandbox lives inside the project. */
export function workerSandboxDir(realRoot: string, jobId: string): string {
  return path.join(realRoot, ".kairo", "worker-sandboxes", jobId.replace(/[^a-z0-9_-]/gi, "_"));
}

/** Create the sandbox for a job: a mirrored copy of the project with heavy dirs linked. */
export function createWorkerSandbox(jobId: string, realRoot: string): WorkerSandbox {
  const root = workerSandboxDir(realRoot, jobId);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  copyTree(realRoot, root, { files: MAX_FILES });
  linkOrSkip(realRoot, root, "node_modules");
  linkOrSkip(realRoot, root, ".git");
  return { root, realRoot };
}

export interface SandboxChange {
  rel: string;
  kind: "added" | "changed";
  before: string | null;
  after: string;
}

/** Every file the sandbox changed or added versus the real project. */
export function collectSandboxChanges(sb: WorkerSandbox): SandboxChange[] {
  const out: SandboxChange[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || SKIP.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs); continue; }
      const rel = path.relative(sb.root, abs).split(path.sep).join("/");
      const real = path.join(sb.realRoot, rel);
      const after = fs.readFileSync(abs);
      if (!fs.existsSync(real)) {
        out.push({ rel, kind: "added", before: null, after: after.toString("utf8") });
      } else {
        const before = fs.readFileSync(real);
        if (!before.equals(after)) out.push({ rel, kind: "changed", before: before.toString("utf8"), after: after.toString("utf8") });
      }
    }
  };
  try { walk(sb.root); } catch { /* */ }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** A compact unified-style diff (common prefix/suffix trimmed) for one change. */
export function diffChange(c: SandboxChange, maxLines = 220): string {
  const beforeLines = (c.before ?? "").split("\n");
  const afterLines = c.after.split("\n");
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) start++;
  let endB = beforeLines.length, endA = afterLines.length;
  while (endB > start && endA > start && beforeLines[endB - 1] === afterLines[endA - 1]) { endB--; endA--; }
  const removed = beforeLines.slice(start, endB);
  const added = afterLines.slice(start, endA);
  const body = [...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)];
  const shown = body.length > maxLines ? [...body.slice(0, maxLines), `… (${body.length - maxLines} more diff lines)`] : body;
  return `--- ${c.rel} (${c.kind})\n@@ lines ${start + 1}..@@\n${shown.join("\n")}`;
}

/** Apply sandbox changes to the real project (the manager's accept). Returns the file list. */
export function applySandboxChanges(sb: WorkerSandbox): string[] {
  const changes = collectSandboxChanges(sb);
  for (const c of changes) {
    const real = path.join(sb.realRoot, ...c.rel.split("/"));
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, c.after);
  }
  return changes.map((c) => c.rel);
}

/** Discard the sandbox (the manager's reject). */
export function discardSandbox(sb: WorkerSandbox): void {
  try { fs.rmSync(sb.root, { recursive: true, force: true }); } catch { /* */ }
}

/**
 * Delete leftover sandboxes nobody decided on (accept/reject removes the decided ones
 * immediately). Anything older than maxAgeMs is stale and gets cleaned at startup.
 */
export function purgeStaleSandboxes(realRoot: string, maxAgeMs = 7 * 24 * 3600 * 1000): number {
  const base = path.join(realRoot, ".kairo", "worker-sandboxes");
  let removed = 0;
  try {
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      const p = path.join(base, e.name);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > maxAgeMs) { fs.rmSync(p, { recursive: true, force: true }); removed++; }
      } catch { /* */ }
    }
  } catch { /* none yet */ }
  return removed;
}
