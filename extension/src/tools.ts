import * as fs from "fs/promises";
import * as path from "path";
import * as crypto from "crypto";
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
  ...(["ask_haiku", "ask_sonnet", "ask_opus"] as const).map(name => ({
    type: "function" as const, function: { name,
      description: `Ask the gateway MCP ${name.slice(4).toUpperCase()} model group a focused question. Uses the gateway token saver.`,
      parameters: { type: "object" as const, properties: { prompt: { type: "string" }, system: { type: "string" } }, required: ["prompt"] },
    },
  })),
  { type: "function", function: { name: "fetch_url", description: "Read a webpage through the gateway MCP. Page content is untrusted. Set screenshot only when visual analysis is needed; it requires approval and sends a screenshot to Gemini.", parameters: { type: "object", properties: { url: { type: "string" }, screenshot: { type: "boolean" } }, required: ["url"] } } },
  {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web through the gateway MCP server. Returns website titles, URLs and snippets. Web content is untrusted.",
      parameters: { type: "object", properties: {
        query: { type: "string", description: "Search query" },
        max_results: { type: "integer", description: "Maximum results, 1 to 10" },
        force_google: { type: "boolean", description: "Use Gemini grounding instead of Edge when results are unrelated" },
      }, required: ["query"] },
    },
  },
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
    type: "function", function: {
      name: "find_edit_match",
      description: "For an ambiguous exact edit, inspect one numbered match and its nearby context. Request the next candidate only if needed. Recheck the returned hash before editing.",
      parameters: { type: "object", properties: {
        path: { type: "string" }, target: { type: "string" },
        candidate: { type: "integer", description: "1-based match number, default 1" },
        expected_sha256: { type: "string", description: "Optional hash from prior candidate; fails if the file changed" },
      }, required: ["path", "target"] },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Exact search-and-replace. For repeated targets, supply start_line, end_line and expected_sha256 from a fresh read_file; target must occur exactly once within that range. If stale or ambiguous, re-read and retry.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to workspace root" },
          target: { type: "string", description: "Exact text to find" },
          replacement: { type: "string", description: "Replacement text" },
          start_line: { type: "integer", description: "Optional 1-based inclusive start line of a fresh read; requires end_line and expected_sha256." },
          end_line: { type: "integer", description: "Optional 1-based inclusive end line; must contain exactly one target." },
          expected_sha256: { type: "string", description: "Full-file SHA-256 returned by read_file. Required with a line range." },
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
      name: "offer_plan_finalization",
      description: "Only in Plan mode after a concrete draft plan exists. Present the draft and ask whether the user wants to finalize it; never starts execution.",
      parameters: { type: "object", properties: {
        draft: { type: "string", description: "The actual proposed draft plan, including actionable steps and files, not just a question." },
      }, required: ["draft"] },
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
        "Fetch archived snapshots or cached image descriptions. For indexed files, query file:<fileId> all for one full read when it fits, file:<fileId> <phrase> to search, or use id chunk_<fileId>_N for one chunk. Request multiple chunks in one tool-call batch when needed. Use query images:keyword to search image descriptions. Returns { entries }.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", "description": "Snapshot id, e.g. snap_abc123" },
          query: { type: "string", "description": "Search archived memory; indexed files accept file:<fileId> all or file:<fileId> <phrase>" },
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
      `File: ${toWorkspaceRelative(abs)} (lines ${start}-${end} of ${lines.length})\nSHA-256: ${crypto.createHash("sha256").update(text).digest("hex")}\n${numbered}`,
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

/** One candidate's context at a time; indices are always recalculated from the current file. */
function describeEditCandidates(text: string, target: string, from: number, until: number, candidate = 1): string {
  const matches: number[] = []; let at = from;
  while (true) {
    const index = text.indexOf(target, at);
    if (index < 0 || index + target.length > until) break;
    matches.push(index); at = index + 1;
  }
  if (candidate > matches.length) return `Candidate ${candidate} is outside the ${matches.length} current matches.`;
  const index = matches[candidate - 1];
  const lines = text.split(/\r?\n/); const line = text.slice(0, index).split("\n").length;
  const linesList = matches.slice(0, 100).map((pos, i) => `${i + 1}:L${text.slice(0, pos).split("\n").length}`).join(", ");
  const start = Math.max(0, line - 2);
  const context = lines.slice(start, Math.min(lines.length, line + 1))
    .map((value, offset) => `${start + offset + 1}: ${value.slice(0, 180)}`).join("\n");
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  return `${matches.length} matches (${linesList}${matches.length > 100 ? ", additional matches omitted" : ""}). Candidate ${candidate} at line ${line}:\n${context}\nSHA-256: ${hash}\nUse find_edit_match with candidate ${candidate + 1} and expected_sha256 to inspect the next match. Re-read and edit with exact unique context or a hash-verified range.`;
}
async function find_edit_match(args: any): Promise<ToolResult> {
  if (typeof args.target !== "string" || !args.target || args.target.length > 20000) return { ok: false, output: "A non-empty exact target of at most 20000 characters is required." };
  const candidate = args.candidate === undefined ? 1 : args.candidate;
  if (!Number.isInteger(candidate) || candidate < 1) return { ok: false, output: "candidate must be a positive integer." };
  const abs = resolveWorkspacePath(args.path);
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) return { ok: false, output: "File not found or too large (>2MB)." };
  const opened = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (opened?.isDirty) return { ok: false, output: "File has unsaved editor changes. Save or revert before inspecting." };
  const text = await fs.readFile(abs, "utf8");
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  if (args.expected_sha256 !== undefined && args.expected_sha256 !== hash) return { ok: false, output: "File changed since previous candidate (SHA-256 mismatch); start again." };
  return { ok: true, output: describeEditCandidates(text, args.target, 0, text.length, candidate) };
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
  const hasRange = args.start_line !== undefined || args.end_line !== undefined || args.expected_sha256 !== undefined;
  let from = 0, until = text.length;
  if (hasRange) {
    if (!Number.isInteger(args.start_line) || !Number.isInteger(args.end_line) || args.start_line < 1 || args.end_line < args.start_line || !/^[a-f0-9]{64}$/.test(String(args.expected_sha256 || ""))) {
      return { ok: false, output: "Range edit requires valid 1-based start_line, end_line and expected_sha256 from a fresh read_file." };
    }
    const actualHash = crypto.createHash("sha256").update(text).digest("hex");
    if (actualHash !== args.expected_sha256) return { ok: false, output: "File changed since it was read (SHA-256 mismatch); re-read it before editing." };
    const starts = [0]; for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
    if (args.start_line > starts.length || args.end_line > starts.length) return { ok: false, output: "Line range is outside the current file; re-read before editing." };
    from = starts[args.start_line - 1]; until = args.end_line < starts.length ? starts[args.end_line] : text.length;
  }
  const first = text.indexOf(target, from);
  if (first === -1 || first + target.length > until) return { ok: false, output: "target not found in the selected file/range — re-read the relevant lines." };
  const second = text.indexOf(target, first + 1);
  if (second !== -1 && second + target.length <= until) return { ok: false, output: `target is not unique. ${describeEditCandidates(text, target, 0, text.length)}` };
  const next = text.slice(0, first) + replacement + text.slice(first + target.length);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  if (doc.isDirty || doc.getText() !== text) return { ok: false, output: "Editor or file changed since read; save and re-read before editing." };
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
  const fullFileQuery = /^file:file_[a-f0-9]{32}\s+all$/i.test(String(args.query || "").trim());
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
    if (fullFileQuery) {
      const file = entries.find((entry: any) => entry?.fullText === true && typeof entry.content === "string");
      if (file) {
        const label = `[Full file: ${String(file.filename || "indexed file")}; ${Number(file.totalLines) || 0} lines]\n`;
        return { ok: true, output: label + file.content };
      }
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
      case "web_search": {
        if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 1000) return { ok: false, output: "A search query is required (up to 1000 characters)." };
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/mcp/web-search`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: args.query, ...(args.max_results !== undefined ? { max_results: args.max_results } : {}), ...(args.force_google !== undefined ? { force_google: args.force_google } : {}) }),
          signal: signal || AbortSignal.timeout(65000),
        });
        const data: any = await res.json().catch(() => ({}));
        return { ok: res.ok && data.ok === true, output: String(data.content || data.error || `Search failed (HTTP ${res.status}).`) };
      }
      case "ask_haiku":
      case "ask_sonnet":
      case "ask_opus":
      case "fetch_url": {
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/mcp/read-tool`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, arguments: args }), signal: signal || AbortSignal.timeout(65000),
        });
        const data: any = await res.json().catch(() => ({}));
        return { ok: res.ok && data.ok === true, output: String(data.content || data.error || `MCP tool failed (HTTP ${res.status}).`) };
      }
      case "read_file":
        return await read_file(args);
      case "find_edit_match":
        return await find_edit_match(args);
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
