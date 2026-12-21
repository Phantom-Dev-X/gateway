import * as fs from "fs";
import * as path from "path";
import type { GatewayClient } from "../gateway/client";
import type { ToolDef } from "../shared/protocol";

/** One Supabase tool as the gateway describes it. */
export interface SupabaseToolInfo { name: string; group: string; writes: "always" | "some" | "never"; description: string; parameters: Record<string, unknown> }
export interface SupabaseGroupInfo { name: string; about: string; tools: string[] }

/** load_tools name of a whole group, e.g. "supabase:database". */
export const groupKey = (group: string) => `supabase:${group}`;
export const isSupabaseName = (name: string) => /^supabase_[a-z_]+$/.test(name);

/**
 * The Supabase tools for one request. Groups are listed by name in load_tools until the model
 * loads them (each group costs nothing until then).
 */
export interface SupabaseToolset {
  project: { ref: string; name: string };
  /** Tools offered in this mode (read-only modes drop tools that only make changes). */
  defs: ToolDef[];
  /** Every Supabase tool name, also the ones this mode does not offer (for a clear refusal). */
  allNames: Set<string>;
  groups: { key: string; about: string; tools: string[] }[];
  groupOf: (tool: string) => string | undefined;
}

let cache: { url: string; at: number; tools: SupabaseToolInfo[]; groups: SupabaseGroupInfo[] } | null = null;
const CACHE_MS = 10 * 60 * 1000;

export async function loadSupabaseToolset(gateway: GatewayClient, project: { ref: string; name: string }, readOnly: boolean): Promise<SupabaseToolset> {
  if (!cache || cache.url !== gateway.url || Date.now() - cache.at > CACHE_MS) {
    const r = await gateway.supabase<{ tools: SupabaseToolInfo[]; groups: SupabaseGroupInfo[] }>("GET", "/tools", undefined, { timeoutMs: 5000 });
    cache = { url: gateway.url, at: Date.now(), tools: (r.tools || []).filter((t) => isSupabaseName(t.name)), groups: r.groups || [] };
  }
  const offered = cache.tools.filter((t) => !(readOnly && t.writes === "always"));
  const offeredNames = new Set(offered.map((t) => t.name));
  const byTool = new Map(cache.tools.map((t) => [t.name, t.group]));
  return {
    project,
    defs: offered.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }) as ToolDef),
    allNames: new Set(cache.tools.map((t) => t.name)),
    groups: cache.groups
      .map((g) => ({ key: groupKey(g.name), about: g.about, tools: g.tools.filter((n) => offeredNames.has(n)) }))
      .filter((g) => g.tools.length),
    groupOf: (tool) => byTool.get(tool),
  };
}

/** For tests. */
export function _resetSupabaseToolCache() { cache = null; }

/**
 * The table names of the database (one short line) for the system prompt, so the AI knows what
 * exists. The full map (columns, keys, functions…) costs 2–3k tokens, so it is not sent with every
 * request: the AI calls supabase_map when it needs it. The gateway caches the map and clears it
 * after changes.
 */
export async function loadSupabaseMap(gateway: GatewayClient, connectionId: string, ref: string, signal?: AbortSignal): Promise<string> {
  const q = new URLSearchParams({ connection: connectionId, project: ref, names: "1" });
  const r = await gateway.supabase<{ text?: string }>("GET", `/map?${q.toString()}`, undefined, { timeoutMs: 20000, signal });
  return typeof r?.text === "string" ? r.text.trim() : "";
}

export function supabaseMapSection(projectName: string, names: string): string {
  return `# Supabase database (project "${projectName}")
${names}
Before you write SQL or app code that reads or writes the database, call supabase_map (tables, columns, relations, functions, enums, buckets) or supabase_describe for a specific object; use verified schema-qualified names and never invent a column or table. For an error, inspect the relevant table, triggers, function bodies, policies and actual conditions, not just object names; distinguish a plausible cause from one proven by the observed request. Verify authorization and existing behavior before proposing changes. If information is missing, say so and ask before adding a column or table.`;
}

/** Supabase tools that are always offered (small, and needed before any database work). */
export const ALWAYS_OFFERED_SUPABASE = new Set(["supabase_map"]);

/** One line per group for the load_tools description, and the note on top of it. */
export function supabaseLoaderText(set: SupabaseToolset, readOnly: boolean): { extra: Record<string, string>; note: string } {
  const extra: Record<string, string> = {};
  for (const g of set.groups) extra[g.key] = `Supabase ${g.about} (${g.tools.join(", ")})`;
  const note = `Supabase project "${set.project.name}" is connected for this workspace: load a supabase:<group> to use its tools (several groups in one call is fine). ` +
    (readOnly
      ? "This mode is read-only: load supabase:database and use supabase_describe or supabase_query to inspect relevant metadata; do not change data. Direct database changes need a normal Build-mode request; staged executors do not have Supabase tools."
      : "Every change shows the user its SQL or details and waits for approval unless they allowed changes for this project. Read before you change (supabase_map, supabase_describe).");
  return { extra, note };
}

/** Which tools are loaded: a loaded group loads all its tools; a tool loaded or called on its own counts too. */
export function loadedSupabaseDefs(set: SupabaseToolset, loaded: Set<string>): ToolDef[] {
  return set.defs.filter((d) => {
    const g = set.groupOf(d.function.name);
    return ALWAYS_OFFERED_SUPABASE.has(d.function.name) || loaded.has(d.function.name) || (!!g && loaded.has(groupKey(g)));
  });
}

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/x-icon",
  ".pdf": "application/pdf", ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".html": "text/html", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript", ".ts": "application/typescript", ".xml": "application/xml", ".zip": "application/zip", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".sql": "application/sql", ".yaml": "application/yaml", ".yml": "application/yaml",
};
export const mimeFor = (file: string) => MIME[path.extname(file).toLowerCase()] || "application/octet-stream";

// Sent base64-encoded (a third larger) in one JSON request; the gateway accepts up to 50 MB.
const MAX_UPLOAD = 35 * 1024 * 1024;
const MAX_FUNCTION_FILE = 2 * 1024 * 1024;

/**
 * Turn workspace paths in the arguments into file contents for the gateway (storage upload, Edge
 * Function deploy). `resolve` maps a workspace path to an absolute path inside the workspace (it
 * throws for paths outside it). The original arguments are left as the model sent them.
 */
export function expandSupabaseFiles(name: string, args: any, resolve: (p: string) => string): { args?: any; error?: string } {
  const out = { ...args };
  try {
    if (name === "supabase_storage" && out.action === "upload" && typeof out.file === "string" && out.file.trim()) {
      const abs = resolve(out.file);
      // lstat, never stat: a symlink inside the workspace can point at anything on the machine, and
      // these bytes leave for a third-party service. A cloned repo can plant such a link.
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) return { error: `${out.file} is a symbolic link; Kairo uploads only real workspace files (a link can point outside the workspace).` };
      if (!st.isFile()) return { error: `${out.file} is not a file.` };
      if (st.size > MAX_UPLOAD) return { error: `${out.file} is ${(st.size / 1048576).toFixed(1)} MB; uploads through Kairo are limited to 35 MB (upload bigger files in the Supabase dashboard).` };
      out.content_base64 = fs.readFileSync(abs).toString("base64");
      if (!out.content_type) out.content_type = mimeFor(abs);
      if (!out.path) out.path = path.basename(abs);
      delete out.file; delete out.content;
    }
    if (name === "supabase_edge_function" && out.action === "deploy") {
      const files: unknown[] = Array.isArray(out.files) ? out.files : [];
      if (!files.length) return { error: `Deploying needs "files": the function's workspace files, e.g. ["supabase/functions/${out.slug || "my-function"}/index.ts"].` };
      const folder = `supabase/functions/${out.slug}/`;
      out.file_contents = files.map((f) => {
        const rel = String(f).replace(/\\/g, "/").replace(/^\.\//, "");
        const abs = resolve(rel);
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) throw new Error(`${rel} is a symbolic link; deploy real files from the workspace.`);
        if (!st.isFile()) throw new Error(`${rel} is not a file.`);
        if (st.size > MAX_FUNCTION_FILE) throw new Error(`${rel} is larger than 2 MB.`);
        return { name: rel.startsWith(folder) ? rel.slice(folder.length) : path.basename(rel), content: fs.readFileSync(abs, "utf8") };
      });
      delete out.files;
    }
  } catch (err: any) {
    return { error: err?.code === "ENOENT" ? `File not found: ${String(err.path || "").split(/[\\/]/).slice(-3).join("/") || "check the path"}.` : String(err?.message || err) };
  }
  return { args: out };
}
