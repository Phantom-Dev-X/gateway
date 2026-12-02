import * as fs from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { exec } from "child_process";
import { getWorkspaceRoot, resolveWorkspacePath, toWorkspaceRelative } from "./paths";

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "out",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  ".vscode",
  ".idea",
  "coverage",
  "__pycache__",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  ".venv",
  "venv",
]);

const MAX_LIST = 100;
const MAX_SEARCH = 30;
const DEFAULT_READ_LINES = 200;
const MAX_CMD_CHARS = 4000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface ToolResult {
  ok: boolean;
  output: string;
}

export const TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read file lines. Default chunk is 200 lines. Line numbers are 1-based.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to workspace root" },
          start_line: { type: "number", description: "1-based start line (default 1)" },
          end_line: { type: "number", description: "1-based inclusive end line" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Exact search-and-replace. `target` must appear exactly once. Prefer this over write_file for small changes.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to workspace root" },
          target: { type: "string", description: "Exact text to find" },
          replacement: { type: "string", description: "Replacement text" },
        },
        required: ["path", "target", "replacement"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file with full content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to workspace root" },
          content: { type: "string", description: "Full file content" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List workspace files (skips node_modules/.git/dist; capped at 100 entries).",
      parameters: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Directory relative to root (default: root)" },
          depth: { type: "number", description: "Max depth (default 3)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search text across workspace files. Returns up to 30 matches.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal text to find" },
          glob: { type: "string", description: "Optional filename glob like *.ts" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command in the workspace. stdout/stderr truncated to last 4000 chars.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_question",
      description: "Pause and ask the user a clarifying question. Returns their answer.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "Question to show the user" },
          options: {
            type: "array",
            items: { type: "string" },
            description: "Optional multiple-choice options",
          },
        },
        required: ["question"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_image",
      description: "Copy a stored original image into a new workspace file when the user needs the actual image in the project. Cannot overwrite existing files.",
      parameters: { type: "object", properties: {
        imageId: { type: "string", description: "Stored image ID from the placeholder" },
        path: { type: "string", description: "New workspace-relative path with matching image extension" },
      }, required: ["imageId", "path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_image",
      description: "Ask for a closer image inspection only when the cached description is insufficient. Explain the reason and question; re-sending the image requires user approval and may use quota.",
      parameters: { type: "object", properties: {
        imageId: { type: "string", description: "Image ID from the placeholder" },
        question: { type: "string", description: "Specific visual detail to examine" },
        reason: { type: "string", description: "Why the cached description is not sufficient" },
      }, required: ["imageId", "question", "reason"] },
    },
  },
  {
    type: "function",
    function: {
      name: "recall_memory",
      description:
        "Fetch archived snapshots, indexed file chunks, or a cached image description by image_ id. Use query images:keyword to search image descriptions. Returns { entries }.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", "description": "Snapshot id, e.g. snap_abc123" },
          query: { type: "string", "description": "Free-text search over archived memory" },
        },
      },
    },
  },
] as const;

/** Tools that mutate files or run commands (need approval in Plan mode). */
export const MUTATING_TOOLS = new Set(["edit_file", "write_file", "run_command", "save_image"]);

export function isMutating(name: string): boolean {
  return MUTATING_TOOLS.has(name);
}

function trunc(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 20) + "\n…[truncated]";
}

async function read_file(args: any): Promise<ToolResult> {
  const abs = resolveWorkspacePath(args.path);
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) return { ok: false, output: `File not found: ${args.path}` };
  if (stat.size > MAX_FILE_BYTES) return { ok: false, output: "File too large (>2MB)" };
  const text = await fs.readFile(abs, "utf8");
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, Math.floor(args.start_line ?? 1));
  const end = Math.min(lines.length, Math.floor(args.end_line ?? start + DEFAULT_READ_LINES - 1));
  const slice = lines.slice(start - 1, end);
  const numbered = slice.map((l, i) => `${start + i}\t${l}`).join("\n");
  return {
    ok: true,
    output: trunc(
      `File: ${toWorkspaceRelative(abs)} (lines ${start}-${end} of ${lines.length})\n${numbered}`,
      20000
    ),
  };
}

/**
 * Normalize edit_file args. Models sometimes send a single `diff` field using
 * conflict-style markers: `<<<<<<< SEARCH` / `=======` / `>>>>>>> label`.
 */
export function parseEditParts(raw: any): { target: string; replacement: string } {
  if (raw && typeof raw.target === "string" && typeof raw.replacement === "string") {
    return { target: raw.target, replacement: raw.replacement };
  }
  const d = raw && typeof raw.diff === "string" ? raw.diff : "";
  if (!d) {
    return {
      target: typeof raw?.target === "string" ? raw.target : "",
      replacement: typeof raw?.replacement === "string" ? raw.replacement : "",
    };
  }
  // <<<<<<< SEARCH\n<old>\n=======\n<new>\n>>>>>>> label
  const conflict = d.match(/^<<<<<<<[^\n]*\n([\s\S]*?)\n?=======\n?([\s\S]*?)\n?>>>>>>>[^\n]*$/);
  if (conflict) return { target: conflict[1], replacement: conflict[2] };
  // SEARCH/REPLACE blocks without labels
  const sr = d.match(/<<<\s*SEARCH\s*\n([\s\S]*?)\n?={3,}\n?([\s\S]*?)(?:\n?>>>\s*REPLACE)?$/);
  if (sr) return { target: sr[1], replacement: sr[2] };
  // Plain ======= split
  const idx = d.search(/\n?={3,}\n?/);
  if (idx !== -1) {
    const sep = d.slice(idx).match(/^\n?={3,}\n?/)?.[0] ?? "\n";
    return { target: d.slice(0, idx), replacement: d.slice(idx + sep.length) };
  }
  return { target: d, replacement: "" };
}

async function edit_file(args: any): Promise<ToolResult> {
  const abs = resolveWorkspacePath(args.path);
  const { target, replacement } = parseEditParts(args);
  const opened = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (opened?.isDirty) return { ok: false, output: "File has unsaved editor changes. Save or revert them before editing." };
  if (!target && !replacement) return { ok: false, output: "target/diff must be non-empty" };
  if (!target) return { ok: false, output: "Could not find SEARCH/target block to replace" };
  let text: string;
  try {
    text = await fs.readFile(abs, "utf8");
  } catch {
    return { ok: false, output: `File not found: ${args.path}` };
  }
  const first = text.indexOf(target);
  if (first === -1) return { ok: false, output: "target not found in file" };
  if (text.indexOf(target, first + 1) !== -1) {
    return { ok: false, output: "target is not unique — add more surrounding context" };
  }
  const next = text.slice(0, first) + replacement + text.slice(first + target.length);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  const edit = new vscode.WorkspaceEdit();
  // Full-document replace keeps applyEdit reliable across line endings.
  const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
  edit.replace(doc.uri, fullRange, next);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) return { ok: false, output: "applyEdit failed" };
  await doc.save();
  return { ok: true, output: `Edited ${toWorkspaceRelative(abs)} (${target.length} → ${replacement.length} chars)` };
}

async function write_file(args: any): Promise<ToolResult> {
  const abs = resolveWorkspacePath(args.path);
  const content: string = args.content ?? "";
  const opened = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (opened?.isDirty) return { ok: false, output: "File has unsaved editor changes. Save or revert them before writing." };
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, "utf8");
  // Refresh open editors if any
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs);
  if (doc) {
    const edit = new vscode.WorkspaceEdit();
    const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
    edit.replace(doc.uri, fullRange, content);
    await vscode.workspace.applyEdit(edit);
    await doc.save();
  }
  return { ok: true, output: `Wrote ${toWorkspaceRelative(abs)} (${content.length} chars)` };
}

async function list_files(args: any): Promise<ToolResult> {
  const root = getWorkspaceRoot();
  const startDir = args.dir ? resolveWorkspacePath(args.dir) : root;
  const maxDepth = Math.min(8, Math.max(1, Math.floor(args.depth ?? 3)));
  const results: string[] = [];

  const walk = async (dir: string, depth: number, relBase: string): Promise<void> => {
    if (results.length >= MAX_LIST || depth > maxDepth) return;
    let entries: import("fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= MAX_LIST) return;
      if (ent.name.startsWith(".") && ent.name !== ".env.example") {
        if (ent.isDirectory()) continue;
      }
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        results.push(`${rel}/`);
        await walk(path.join(dir, ent.name), depth + 1, rel);
      } else {
        results.push(rel);
      }
    }
  };

  await walk(startDir, 1, args.dir ? toWorkspaceRelative(startDir) : "");
  const suffix = results.length >= MAX_LIST ? "\n…[capped at 100]" : "";
  return { ok: true, output: (results.join("\n") || "(empty)") + suffix };
}

function globToRegex(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

async function search_files(args: any): Promise<ToolResult> {
  const root = getWorkspaceRoot();
  const query: string = args.query ?? "";
  if (!query) return { ok: false, output: "query required" };
  const globRe = args.glob ? globToRegex(String(args.glob)) : null;
  const matches: string[] = [];
  let scanned = 0;

  const walk = async (dir: string): Promise<void> => {
    if (matches.length >= MAX_SEARCH || scanned > 5000) return;
    let entries: import("fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (matches.length >= MAX_SEARCH || scanned > 5000) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name) || ent.name === ".git") continue;
        await walk(full);
      } else if (ent.isFile()) {
        if (globRe && !globRe.test(ent.name)) continue;
        scanned++;
        if (ent.name.match(/\.(png|jpg|jpeg|gif|webp|ico|pdf|zip|gz|tar|woff2?|ttf|eot|mp4|mp3|wasm)$/i)) {
          continue;
        }
        try {
          const stat = await fs.stat(full);
          if (stat.size > MAX_FILE_BYTES) continue;
          const text = await fs.readFile(full, "utf8");
          if (text.includes("\0")) continue;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (matches.length >= MAX_SEARCH) break;
            if (lines[i].includes(query)) {
              matches.push(`${toWorkspaceRelative(full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            }
          }
        } catch {
          /* skip */
        }
      }
    }
  };

  await walk(root);
  const note =
    matches.length >= MAX_SEARCH
      ? "\n…[capped at 30 matches]"
      : `\n[scanned ${scanned} files]`;
  return { ok: true, output: (matches.join("\n") || "No matches") + note };
}

function run_command(args: any, signal?: AbortSignal): Promise<ToolResult> {
  const command: string = args.command ?? "";
  if (!command) return Promise.resolve({ ok: false, output: "command required" });
  const root = getWorkspaceRoot();
  return new Promise((resolve) => {
    exec(
      command,
      { cwd: root, signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, shell: process.platform === "win32" ? "cmd.exe" : "/bin/bash" },
      (err, stdout, stderr) => {
        let out = "";
        if (stdout) out += stdout;
        if (stderr) out += (out ? "\n--- stderr ---\n" : "") + stderr;
        if (err && !out) out = String(err.message);
        else if (err && err.code !== undefined && !stderr) out += `\n[exit code: ${err.code}]`;
        // Keep last 4000 chars
        if (out.length > MAX_CMD_CHARS) out = "…" + out.slice(-MAX_CMD_CHARS);
        resolve({ ok: !err || (err as any).code === 0, output: out || "(no output)" });
      }
    );
  });
}

/** GET {gateway}/api/memory?id=&query= — gateway token-saver snapshots. */
async function recall_memory(args: any, gatewayUrl: string): Promise<ToolResult> {
  const base = (gatewayUrl || "http://localhost:4000").replace(/\/+$/, "");
  const qs = new URLSearchParams();
  if (args.id) qs.set("id", String(args.id));
  if (args.query) qs.set("query", String(args.query));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  try {
    const res = await fetch(`${base}/api/memory${suffix}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) {
      return {
        ok: false,
        output:
          "GET /api/memory not found on the gateway (404). " +
          "Add the route in src/routes/admin.js — see memory-route-snippet.js.",
      };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, output: `Gateway /api/memory ${res.status}: ${body.slice(0, 400)}` };
    }
    const data = await res.json();
    const entries = Array.isArray(data?.entries) ? data.entries : Array.isArray(data) ? data : [data];
    if (!entries.length) {
      return { ok: true, output: "No archived memory entries matched." };
    }
    // Compact JSON for the model (cap payload)
    let out = JSON.stringify({ entries }, null, 2);
    // Image descriptions and numbered notes must remain complete and valid JSON.
    if (out.length > 20_000 && !String(args.id || "").startsWith("image_")) out = out.slice(0, 20_000) + "\n…[truncated]";
    return { ok: true, output: out };
  } catch (e: any) {
    return {
      ok: false,
      output: `recall_memory failed: ${e?.message ?? e}. Is the gateway running at ${base}?`,
    };
  }
}

export async function executeTool(
  name: string,
  rawArgs: string,
  askQuestion: (question: string, options?: string[]) => Promise<string>,
  gatewayUrl = "http://localhost:4000",
  signal?: AbortSignal,
  imageInspectionApproved = false
): Promise<ToolResult> {
  let args: any = {};
  try {
    args = rawArgs ? JSON.parse(rawArgs) : {};
  } catch {
    return { ok: false, output: `Invalid JSON arguments: ${rawArgs.slice(0, 200)}` };
  }

  try {
    switch (name) {
      case "read_file":
        return await read_file(args);
      case "edit_file":
        return await edit_file(args);
      case "write_file":
        return await write_file(args);
      case "list_files":
        return await list_files(args);
      case "search_files":
        return await search_files(args);
      case "run_command":
        return await run_command(args, signal);
      case "ask_question": {
        const answer = await askQuestion(String(args.question ?? ""), Array.isArray(args.options) ? args.options.map(String) : undefined);
        return { ok: true, output: answer };
      }
      case "recall_memory":
        return await recall_memory(args, gatewayUrl);
      case "save_image": {
        if (!/^image_[a-f0-9]{64}$/.test(String(args.imageId || ""))) return { ok: false, output: "Invalid image ID." };
        const abs = resolveWorkspacePath(args.path);
        const ext = path.extname(abs).toLowerCase();
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/images/${args.imageId}/original`, { signal: signal || AbortSignal.timeout(15000) });
        if (!res.ok) return { ok: false, output: `Could not retrieve original image (HTTP ${res.status}).` };
        const mime = (res.headers.get("content-type") || "").split(";")[0];
        const extensions: Record<string, string[]> = { "image/png": [".png"], "image/jpeg": [".jpg", ".jpeg"], "image/webp": [".webp"], "image/gif": [".gif"] };
        if (!extensions[mime]?.includes(ext)) return { ok: false, output: "File extension must match the stored image format." };
        const bytes = Buffer.from(await res.arrayBuffer());
        if (!bytes.length || bytes.length > 5 * 1024 * 1024) return { ok: false, output: "Invalid image size." };
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, bytes, { flag: "wx" });
        return { ok: true, output: `Saved original image to ${toWorkspaceRelative(abs)} (${bytes.length} bytes).` };
      }
      case "inspect_image": {
        if (!/^image_[a-f0-9]{64}$/.test(String(args.imageId || ""))) return { ok: false, output: "Invalid image ID." };
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/images/${args.imageId}/inspect`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: args.question, reason: args.reason, approved: imageInspectionApproved }), signal: signal || AbortSignal.timeout(60000),
        });
        const data: any = await res.json().catch(() => ({}));
        return { ok: res.ok, output: res.ok ? JSON.stringify(data) : `Image inspection failed: ${data.error || res.statusText}` };
      }
      default:
        return { ok: false, output: `Unknown tool: ${name}` };
    }
  } catch (e: any) {
    return { ok: false, output: e?.message ? String(e.message) : String(e) };
  }
}

/** Build a compact line-diff preview for edit_file approval cards. */
export function buildEditDiff(target: string, replacement: string): string {
  if (!target && !replacement) return "";
  const t = target.length ? target.split("\n") : [];
  const r = replacement.length ? replacement.split("\n") : [];
  const lines: string[] = [];
  const max = 50;
  for (let i = 0; i < Math.min(t.length, max); i++) lines.push("- " + t[i]);
  if (t.length > max) lines.push(`- … (${t.length - max} more removed lines)`);
  for (let i = 0; i < Math.min(r.length, max); i++) lines.push("+ " + r[i]);
  if (r.length > max) lines.push(`+ … (${r.length - max} more added lines)`);
  return lines.join("\n");
}
