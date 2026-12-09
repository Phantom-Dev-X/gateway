/**
 * What an installed library really exports, read from its type definitions (or its JavaScript
 * when it ships no types). Stops the AI from guessing names like icon components one by one.
 */
import * as fs from "fs/promises";
import * as path from "path";

export interface ExportEntry { name: string; file: string; kind: string }

const exists = async (p: string) => !!(await fs.stat(p).catch(() => null));
const isFile = async (p: string) => !!(await fs.stat(p).catch(() => null))?.isFile();

/** "@scope/pkg/sub/path" → ["@scope/pkg", "sub/path"]. */
export function splitSpecifier(spec: string): { pkg: string; sub: string } {
  const parts = spec.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").split("/");
  const n = parts[0]?.startsWith("@") ? 2 : 1;
  return { pkg: parts.slice(0, n).join("/"), sub: parts.slice(n).join("/") };
}

/** The installed package folder, looking in node_modules from `from` up to the workspace root. */
export async function findPackageDir(pkg: string, from: string, root: string): Promise<string | null> {
  let dir = (await isFile(from)) ? path.dirname(from) : from;
  const top = path.resolve(root);
  for (;;) {
    const cand = path.join(dir, "node_modules", pkg);
    if (await exists(path.join(cand, "package.json"))) return cand;
    const parent = path.dirname(dir);
    if (path.resolve(dir) === top || parent === dir) break;
    dir = parent;
  }
  const atRoot = path.join(top, "node_modules", pkg);
  return (await exists(path.join(atRoot, "package.json"))) ? atRoot : null;
}

/** Find a "types" (or "typings") condition inside an exports entry. */
function typesCondition(e: any): string | null {
  if (!e || typeof e !== "object") return null;
  if (Array.isArray(e)) { for (const x of e) { const t = typesCondition(x); if (t) return t; } return null; }
  for (const k of ["types", "typings"]) if (typeof e[k] === "string") return e[k];
  for (const k of ["import", "module", "require", "node", "browser", "default"]) {
    const v = e[k];
    if (v && typeof v === "object") { const t = typesCondition(v); if (t) return t; }
  }
  return null;
}
function jsCondition(e: any): string | null {
  if (typeof e === "string") return e;
  if (!e || typeof e !== "object") return null;
  if (Array.isArray(e)) { for (const x of e) { const t = jsCondition(x); if (t) return t; } return null; }
  for (const k of ["import", "module", "require", "node", "default", "browser"]) { const t = jsCondition(e[k]); if (t) return t; }
  return null;
}

async function entries(dir: string, sub: string): Promise<{ types: string | null; js: string | null; version: string }> {
  let pj: any = {};
  try { pj = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8")); } catch { /* no manifest */ }
  const version = typeof pj.version === "string" ? pj.version : "";
  let types: string | null = null, js: string | null = null;
  if (pj.exports !== undefined) {
    const ex = pj.exports;
    const keyed = ex && typeof ex === "object" && !Array.isArray(ex) && Object.keys(ex).some((k) => k.startsWith("."));
    const entry = keyed ? ex[sub ? `./${sub}` : "."] : sub ? undefined : ex;
    types = typesCondition(entry);
    js = jsCondition(entry);
  }
  if (!types && !sub) types = pj.types || pj.typings || null;
  if (!js && !sub) js = pj.module || pj.main || null;
  const tryFiles = async (list: string[]) => { for (const f of list) if (await isFile(path.join(dir, f))) return f; return null; };
  if (!types) {
    const base = sub || "index";
    types = await tryFiles([`${base}.d.ts`, `${base}/index.d.ts`, ...(js ? [js.replace(/\.(m|c)?js$/, (_m, x) => `.d.${x ? `${x}ts` : "ts"}`)] : [])]);
  }
  if (!js) js = await tryFiles(sub ? [`${sub}.js`, `${sub}/index.js`] : ["index.js"]);
  return { types: types ? path.normalize(types) : null, js: js ? path.normalize(js) : null, version };
}

const ID = "[A-Za-z_$][\\w$]*";
const DECL_RE = new RegExp(`export\\s+(?:declare\\s+)?(?:default\\s+)?(?:abstract\\s+)?(const|let|var|function\\*?|class|interface|type|enum|namespace|module)\\s+(${ID})`, "g");
const LIST_RE = /export\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?/g;
const STAR_AS_RE = new RegExp(`export\\s+\\*\\s+as\\s+(${ID})\\s+from`, "g");
const STAR_RE = /export\s+\*\s+from\s+['"]([^'"]+)['"]/g;
const CJS_RE = new RegExp(`(?:module\\.)?exports\\.(${ID})\\s*=|Object\\.defineProperty\\(\\s*exports\\s*,\\s*['"](${ID})['"]`, "g");

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

async function resolveRelative(fromFile: string, spec: string, dts: boolean): Promise<string | null> {
  const base = path.resolve(path.dirname(fromFile), spec);
  const stem = base.replace(/\.(m|c)?[jt]sx?$/, "");
  const cands = dts
    ? [`${stem}.d.ts`, `${stem}.d.mts`, `${stem}.d.cts`, path.join(base, "index.d.ts"), `${base}.d.ts`, base]
    : [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, "index.js")];
  for (const c of cands) if ((dts ? /\.d\.[mc]?ts$/.test(c) : true) && (await isFile(c))) return c;
  return null;
}

/** Every export name reachable from one entry file (follows `export * from "./x"`). */
export async function collectExports(entry: string, dts: boolean, maxFiles = 800): Promise<{ list: ExportEntry[]; notes: string[]; files: number }> {
  const seenFiles = new Set<string>();
  const byName = new Map<string, ExportEntry>();
  const notes: string[] = [];
  const add = (name: string, file: string, kind: string) => { if (name && !byName.has(name)) byName.set(name, { name, file, kind }); };
  const queue = [entry];
  while (queue.length && seenFiles.size < maxFiles) {
    const file = queue.shift()!;
    if (seenFiles.has(file)) continue;
    seenFiles.add(file);
    let text: string;
    try { text = stripComments(await fs.readFile(file, "utf8")); } catch { continue; }
    for (const m of text.matchAll(DECL_RE)) add(m[2], file, m[1].replace("*", ""));
    for (const m of text.matchAll(LIST_RE)) {
      const typeOnly = !!m[1];
      for (const raw of m[2].split(",")) {
        const item = raw.trim().replace(/^type\s+/, "");
        if (!item) continue;
        const asName = /\bas\s+([\w$]+)$/.exec(item);
        add(asName ? asName[1] : item.split(/\s+/)[0], file, typeOnly || /^type\s/.test(raw.trim()) ? "type" : "");
      }
    }
    for (const m of text.matchAll(STAR_AS_RE)) add(m[1], file, "namespace");
    for (const m of text.matchAll(STAR_RE)) {
      const spec = m[1];
      if (!spec.startsWith(".")) { notes.push(`also re-exports everything from "${spec}"`); continue; }
      const next = await resolveRelative(file, spec, dts);
      if (next) queue.push(next);
    }
    if (/export\s+default\b/.test(text)) add("default", file, "default");
    const eq = new RegExp(`export\\s*=\\s*(${ID})`).exec(text);
    if (eq) notes.push(`CommonJS style: "export = ${eq[1]}" (import it as a default or namespace import)`);
    if (!dts) for (const m of text.matchAll(CJS_RE)) add(m[1] || m[2], file, "");
  }
  if (queue.length) notes.push(`stopped after ${maxFiles} files`);
  return { list: [...byName.values()].filter((e) => e.name !== "__esModule"), notes: [...new Set(notes)], files: seenFiles.size };
}

export async function packageExports(spec: string, o: { from: string; root: string; filter?: string; max?: number }): Promise<{ text: string; error?: string; names?: string[] }> {
  const { pkg, sub } = splitSpecifier(spec);
  if (!pkg || /\s/.test(pkg)) return { text: "", error: `"${spec}" is not a package name. Example: {"package":"@phosphor-icons/react"}` };
  let dir = await findPackageDir(pkg, o.from, o.root);
  if (!dir) return { text: "", error: `${pkg} is not installed in node_modules (looked from ${path.relative(o.root, o.from) || "the workspace root"} up). Check package.json and install it, or check the name.` };
  let info = await entries(dir, sub);
  let typesFrom = "";
  if (!info.types) {
    const tpkg = `@types/${pkg.startsWith("@") ? pkg.slice(1).replace("/", "__") : pkg}`;
    const tdir = await findPackageDir(tpkg, o.from, o.root);
    if (tdir) { const t = await entries(tdir, sub); if (t.types) { info = { ...info, types: t.types }; dir = tdir; typesFrom = tpkg; } }
  }
  const entryRel = info.types || info.js;
  if (!entryRel) return { text: "", error: `Could not find the entry file of ${spec} (no types, main or exports in its package.json). read_file its package.json to see how it is laid out.` };
  const entryAbs = path.join(dir, entryRel);
  const r = await collectExports(entryAbs, !!info.types);
  const show = (f: string) => { const rel = path.relative(o.root, f); return rel.startsWith("..") ? f : rel.split(path.sep).join("/"); };
  const terms = String(o.filter || "").toLowerCase().split(/[\s,|]+/).filter(Boolean);
  const max = o.max ?? 250;
  const head = `${spec}${info.version ? ` ${info.version}` : ""}: ${r.list.length} export${r.list.length === 1 ? "" : "s"} (from ${typesFrom ? `${typesFrom} ` : ""}${show(entryAbs)}${info.types ? "" : ", JavaScript: the package has no type definitions"}).`;
  const label = (e: ExportEntry) => `${e.name}${e.kind === "type" || e.kind === "interface" ? " (type)" : ""}`;
  let body: string;
  let names = r.list.map((e) => e.name);
  if (terms.length) {
    const hits = r.list.filter((e) => terms.some((t) => e.name.toLowerCase().includes(t)));
    names = hits.map((e) => e.name);
    body = hits.length
      ? `${hits.length} match ${terms.map((t) => `"${t}"`).join(" or ")}:\n${hits.slice(0, max).map((e) => `- ${label(e)}  (${show(e.file)})`).join("\n")}${hits.length > max ? `\n… ${hits.length - max} more: narrow the filter` : ""}`
      : `No export name contains ${terms.map((t) => `"${t}"`).join(" or ")}. Try a broader or different word (e.g. the concept: "spin", "load", "circle", "arrow").`;
  } else {
    body = r.list.length > max
      ? `First ${max} names (pass filter to search them all):\n${r.list.slice(0, max).map(label).join(", ")}`
      : r.list.map(label).join(", ");
  }
  const notes = r.notes.length ? `\nNote: ${r.notes.join("; ")}.` : "";
  return { text: `${head}\n${body}${notes}\nUse these exact names (never guess others). For a signature or props, read_file the .d.ts shown or call symbol_info on a usage.`, names };
}
