import * as fsp from "fs/promises";
import * as path from "path";
import { createHash } from "crypto";
import { WalkedFile, isCode, languageOf, walkWorkspace } from "./files";

/**
 * Facts about a workspace gathered by reading it locally (no AI): folders, entry points, routes,
 * services, scripts, stack and conventions. Everything here is verifiable; the AI only adds a
 * short narrative on top (see mapWriter).
 */
export interface FolderFact { path: string; files: number; languages: string[]; sample: string[] }
export interface PackageFact {
  dir: string; name?: string; description?: string; scripts: Record<string, string>; deps: string[];
  main?: string; bin: string[]; type?: string; vscodeExtension: boolean; workspaces: boolean;
}
export interface RouteFact { method: string; route: string; file: string; line: number }
export interface ScriptFact { source: string; name: string; command: string }
export interface WorkspaceFacts {
  root: string;
  scannedAt: number;
  fileCount: number;
  truncated: boolean;
  languages: { name: string; files: number }[];
  topFiles: string[];
  folders: FolderFact[];
  packages: PackageFact[];
  manifests: string[];
  stack: string[];
  entryPoints: { file: string; why: string }[];
  routes: RouteFact[];
  services: { name: string; where: string }[];
  scripts: ScriptFact[];
  checks: { kind: string; command: string }[];
  conventions: string[];
  readme: string;
  fingerprint: string;
}

export type ScanPhase = 0 | 1 | 2 | 3;
export const SCAN_PHASES = [
  "Finding the main project folders",
  "Locating where the app or extension starts",
  "Finding APIs, services and how they connect",
  "Checking the scripts used to run and verify the project",
] as const;

const readText = async (abs: string, max = 400_000): Promise<string | null> => {
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile() || st.size > max) return null;
    return await fsp.readFile(abs, "utf8");
  } catch { return null; }
};
const readJson = async (abs: string): Promise<any> => { const t = await readText(abs); try { return t ? JSON.parse(t) : null; } catch { return null; } };

const FRAMEWORKS: [RegExp, string][] = [
  [/^next$/, "Next.js"], [/^react$/, "React"], [/^vue$/, "Vue"], [/^nuxt$/, "Nuxt"], [/^svelte$|^@sveltejs\/kit$/, "Svelte"], [/^@angular\/core$/, "Angular"],
  [/^solid-js$/, "Solid"], [/^astro$/, "Astro"], [/^express$/, "Express"], [/^fastify$/, "Fastify"], [/^koa$/, "Koa"], [/^@nestjs\/core$/, "NestJS"],
  [/^hono$/, "Hono"], [/^electron$/, "Electron"], [/^react-native$/, "React Native"], [/^vite$/, "Vite"], [/^webpack$/, "webpack"], [/^esbuild$/, "esbuild"],
  [/^typescript$/, "TypeScript"], [/^tailwindcss$/, "Tailwind CSS"], [/^jest$/, "Jest"], [/^vitest$/, "Vitest"], [/^mocha$/, "Mocha"],
  [/^@playwright\/test$|^playwright$/, "Playwright"], [/^cypress$/, "Cypress"], [/^prisma$|^@prisma\/client$/, "Prisma"], [/^drizzle-orm$/, "Drizzle"],
  [/^mongoose$/, "Mongoose"], [/^typeorm$/, "TypeORM"], [/^sequelize$/, "Sequelize"], [/^pg$/, "PostgreSQL client"], [/^redis$|^ioredis$/, "Redis"],
  [/^socket\.io$|^ws$/, "WebSockets"], [/^graphql$|^@apollo\/server$/, "GraphQL"], [/^trpc$|^@trpc\/server$/, "tRPC"], [/^zod$/, "Zod"],
  [/^eslint$/, "ESLint"], [/^prettier$/, "Prettier"], [/^@types\/vscode$/, "VS Code API"],
];
const PY_FRAMEWORKS: [RegExp, string][] = [
  [/^django\b/i, "Django"], [/^flask\b/i, "Flask"], [/^fastapi\b/i, "FastAPI"], [/^pytest\b/i, "pytest"], [/^sqlalchemy\b/i, "SQLAlchemy"],
  [/^pydantic\b/i, "Pydantic"], [/^celery\b/i, "Celery"], [/^numpy\b/i, "NumPy"], [/^pandas\b/i, "pandas"], [/^torch\b/i, "PyTorch"],
];

const ENTRY_CANDIDATES: [RegExp, string][] = [
  [/^(src\/)?(index|main|app|server|cli)\.(ts|tsx|js|mjs|cjs|jsx)$/, "conventional entry file"],
  [/^(src\/)?extension\.(ts|js)$/, "VS Code extension activation"],
  [/^(src\/)?(pages\/_app|app\/layout|app\/page)\.(tsx|jsx|ts|js)$/, "Next.js app shell"],
  [/^(src\/)?main\.(py|go|rs)$/, "program entry"],
  [/^(app|wsgi|asgi|manage)\.py$/, "Python app entry"],
  [/^cmd\/[^/]+\/main\.go$/, "Go command"],
  [/^src\/(lib|main)\.rs$/, "Rust crate root"],
  [/^index\.html$|^public\/index\.html$|^src\/index\.html$/, "web page entry"],
  [/^Dockerfile$/, "container entry"],
];

const ROUTE_PATTERNS: { re: RegExp; method: (m: RegExpExecArray) => string; route: (m: RegExpExecArray) => string }[] = [
  // Express / Koa router / Fastify / Hono:  router.get('/x', ...)  app.post("/x")
  { re: /\b(?:app|router|server|api|route[rs]?|fastify|r)\.(get|post|put|patch|delete|options|head|all)\(\s*(['"`])(\/[^'"`]*)\2/g, method: (m) => m[1].toUpperCase(), route: (m) => m[3] },
  // app.use('/api', router)
  { re: /\b(?:app|router|server)\.use\(\s*(['"`])(\/[^'"`]*)\1/g, method: () => "USE", route: (m) => m[2] },
  // FastAPI / Flask / Blueprints:  @app.get("/x")  @router.post('/x')  @bp.route("/x")
  { re: /@(?:app|router|bp|blueprint|api)\.(get|post|put|patch|delete|route)\(\s*(['"])(\/[^'"]*)\2/g, method: (m) => (m[1] === "route" ? "ANY" : m[1].toUpperCase()), route: (m) => m[3] },
  // NestJS:  @Get('x')
  { re: /@(Get|Post|Put|Patch|Delete)\(\s*(['"])([^'"]*)\2\s*\)/g, method: (m) => m[1].toUpperCase(), route: (m) => "/" + m[3].replace(/^\//, "") },
  // Go net/http and chi/gin/echo:  http.HandleFunc("/x"  r.GET("/x"
  { re: /\b(?:http\.HandleFunc|mux\.HandleFunc|\w+\.(GET|POST|PUT|PATCH|DELETE))\(\s*"(\/[^"]*)"/g, method: (m) => m[1] || "ANY", route: (m) => m[2] },
];

const SERVICE_DIR = /(^|\/)(services?|workers?|jobs|queues?|cron|tasks|daemons?|integrations|clients|adapters|providers)$/i;
const SERVICE_FILE = /(^|\/)([A-Za-z0-9_-]+)[._-]?(service|worker|job|queue|client|adapter)\.(ts|js|mjs|py|go)$/i;

/** Blanks out comments (keeping line numbers) so commented-out or documented routes are not reported. */
export function stripComments(text: string, rel: string): string {
  const keepLines = (m: string) => m.replace(/[^\n]/g, " ");
  if (/\.py$/.test(rel)) return text.replace(/^[ \t]*#.*$/gm, keepLines);
  return text.replace(/\/\*[\s\S]*?\*\//g, keepLines).replace(/(^|[^:\w"'`\\])\/\/.*$/gm, (m, pre) => pre + keepLines(m.slice(pre.length)));
}

function lineOf(text: string, index: number) {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

export class WorkspaceScanner {
  private files: WalkedFile[] = [];
  private facts: WorkspaceFacts;

  constructor(private readonly root: string) {
    this.facts = {
      root, scannedAt: Date.now(), fileCount: 0, truncated: false, languages: [], topFiles: [], folders: [], packages: [], manifests: [],
      stack: [], entryPoints: [], routes: [], services: [], scripts: [], checks: [], conventions: [], readme: "", fingerprint: "",
    };
  }

  /** Runs the phases in order, calling onPhase before each one. */
  async scan(onPhase?: (phase: ScanPhase) => void | Promise<void>): Promise<WorkspaceFacts> {
    await onPhase?.(0); await this.structure();
    await onPhase?.(1); await this.entries();
    await onPhase?.(2); await this.apis();
    await onPhase?.(3); await this.scriptsAndChecks();
    this.facts.fingerprint = fingerprint(this.facts);
    this.facts.scannedAt = Date.now();
    return this.facts;
  }

  private abs(rel: string) { return path.join(this.root, rel); }
  private has(rel: string) { return this.files.some((f) => f.rel === rel); }

  /* Phase 1: folders, languages, manifests, packages, stack, readme */
  private async structure() {
    const { files, truncated } = await walkWorkspace(this.root);
    this.files = files;
    const f = this.facts;
    f.fileCount = files.length; f.truncated = truncated;
    const langs = new Map<string, number>();
    for (const file of files) { const l = languageOf(file.rel); if (l) langs.set(l, (langs.get(l) || 0) + 1); }
    f.languages = [...langs].map(([name, n]) => ({ name, files: n })).sort((a, b) => b.files - a.files).slice(0, 8);
    f.topFiles = files.filter((x) => !x.rel.includes("/")).map((x) => x.rel).slice(0, 40);

    // Folders: top level, plus one level deeper inside big source roots (src/, app/, packages/, lib/…).
    const byDir = new Map<string, WalkedFile[]>();
    const add = (dir: string, file: WalkedFile) => { const list = byDir.get(dir) || []; list.push(file); byDir.set(dir, list); };
    // Sub-packages (folders with their own manifest, e.g. extension/ or packages/web/) show their children too.
    const pkgDirs = new Set(files.filter((x) => /(^|\/)(package\.json|pyproject\.toml|go\.mod|Cargo\.toml)$/.test(x.rel) && x.rel.includes("/") && x.rel.split("/").length <= 3).map((x) => path.posix.dirname(x.rel)));
    for (const file of files) {
      const parts = file.rel.split("/");
      if (parts.length < 2) continue;
      const dirs = new Set<string>([parts[0]]);
      for (const pd of pkgDirs) if (file.rel.startsWith(pd + "/")) { dirs.add(pd); const rest = file.rel.slice(pd.length + 1).split("/"); if (rest.length >= 2) dirs.add(`${pd}/${rest[0]}`); }
      if (parts.length >= 3 && /^(src|app|lib|packages|apps|services|libs|server|client|internal|pkg|cmd)$/.test(parts[0])) dirs.add(`${parts[0]}/${parts[1]}`);
      // Inside nested source roots (extension/src/x, packages/a/src/x): the source root and its children.
      for (let i = 1; i <= 2 && i < parts.length - 1; i++) {
        if (parts[i] !== "src") continue;
        dirs.add(parts.slice(0, i + 1).join("/"));
        if (parts.length >= i + 3) dirs.add(parts.slice(0, i + 2).join("/"));
      }
      for (const d of dirs) add(d, file);
    }
    f.folders = [...byDir].map(([dir, list]) => {
      const counts = new Map<string, number>();
      for (const x of list) { const l = languageOf(x.rel); if (l) counts.set(l, (counts.get(l) || 0) + 1); }
      const sample = list.filter((x) => isCode(x.rel)).sort((a, b) => b.size - a.size).slice(0, 4).map((x) => x.rel.slice(dir.length + 1));
      return { path: dir, files: list.length, languages: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l]) => l), sample };
    }).sort((a, b) => a.path.localeCompare(b.path)).slice(0, 80);

    // Manifests and packages (monorepos: every package.json outside skipped folders, max 25).
    const manifestNames = /(^|\/)(package\.json|pyproject\.toml|requirements\.txt|setup\.py|Pipfile|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|pubspec\.yaml|deno\.json|Makefile|Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)$/;
    f.manifests = files.filter((x) => manifestNames.test(x.rel) && x.rel.split("/").length <= 3).map((x) => x.rel).slice(0, 40);
    const stack = new Set<string>();
    for (const rel of f.manifests.filter((m) => m.endsWith("package.json")).slice(0, 25)) {
      const pkg = await readJson(this.abs(rel));
      if (!pkg || typeof pkg !== "object") continue;
      const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) });
      const bin = typeof pkg.bin === "string" ? [pkg.bin] : pkg.bin && typeof pkg.bin === "object" ? Object.values(pkg.bin).map(String) : [];
      f.packages.push({
        dir: path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel), name: pkg.name, description: typeof pkg.description === "string" ? pkg.description.slice(0, 300) : undefined,
        scripts: pkg.scripts && typeof pkg.scripts === "object" ? Object.fromEntries(Object.entries(pkg.scripts).map(([k, v]) => [k, String(v).slice(0, 200)])) : {},
        deps, main: typeof pkg.main === "string" ? pkg.main : typeof pkg.module === "string" ? pkg.module : undefined, bin,
        type: pkg.type, vscodeExtension: !!(pkg.engines?.vscode || pkg.contributes), workspaces: !!pkg.workspaces,
      });
      for (const d of deps) for (const [re, name] of FRAMEWORKS) if (re.test(d)) stack.add(name);
      if (pkg.engines?.vscode) stack.add("VS Code extension");
      stack.add("Node.js");
    }
    const pyText = [await readText(this.abs("requirements.txt")), await readText(this.abs("pyproject.toml"))].filter(Boolean).join("\n");
    if (pyText) { stack.add("Python"); for (const line of pyText.split(/\r?\n/)) for (const [re, name] of PY_FRAMEWORKS) if (re.test(line.replace(/^\s*["']?/, ""))) stack.add(name); }
    if (f.manifests.includes("go.mod")) stack.add("Go");
    if (f.manifests.includes("Cargo.toml")) stack.add("Rust");
    if (f.manifests.some((m) => /pom\.xml|build\.gradle/.test(m))) stack.add("JVM (Maven/Gradle)");
    if (f.manifests.includes("Gemfile")) stack.add("Ruby");
    if (f.manifests.includes("composer.json")) stack.add("PHP");
    if (f.manifests.includes("pubspec.yaml")) stack.add("Dart/Flutter");
    if (f.manifests.some((m) => /Dockerfile|compose/.test(m))) stack.add("Docker");
    f.stack = [...stack];
    const readme = files.find((x) => /^readme(\.md|\.txt|\.rst)?$/i.test(x.rel));
    if (readme) f.readme = ((await readText(this.abs(readme.rel), 200_000)) || "").replace(/<[^>]+>/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 2500);
  }

  /* Phase 2: entry points */
  private async entries() {
    const out = new Map<string, string>();
    const norm = (dir: string, p: string) => path.posix.normalize(path.posix.join(dir, p.replace(/^\.\//, "")));
    for (const pkg of this.facts.packages) {
      const label = pkg.name ? `${pkg.name}` : pkg.dir || "root package";
      if (pkg.main) out.set(norm(pkg.dir, pkg.main), pkg.vscodeExtension ? `VS Code extension main (${label})` : `package main (${label})`);
      for (const b of pkg.bin) out.set(norm(pkg.dir, b), `CLI bin (${label})`);
      const start = pkg.scripts.start || pkg.scripts.dev || pkg.scripts.serve;
      const m = start && /\b(?:node|tsx|ts-node|nodemon|bun|deno run)\s+(?:--[\w-]+\s+)*([\w./-]+\.(?:m?[jt]sx?|cjs))/.exec(start);
      if (m) out.set(norm(pkg.dir, m[1]), `started by "${pkg.scripts.start ? "start" : pkg.scripts.dev ? "dev" : "serve"}" script (${label})`);
    }
    for (const file of this.files) {
      const rel = file.rel;
      const inPkg = this.facts.packages.find((p) => p.dir && rel.startsWith(p.dir + "/"));
      const local = inPkg ? rel.slice(inPkg.dir.length + 1) : rel;
      for (const [re, why] of ENTRY_CANDIDATES) if (re.test(local) && !out.has(rel)) out.set(rel, inPkg ? `${why} (${inPkg.name || inPkg.dir})` : why);
    }
    // Compiled mains (out/extension.js) are reported against their source when it exists.
    const entries: { file: string; why: string }[] = [];
    for (const [file, why] of out) {
      if (!this.has(file)) {
        const src = file.replace(/^(.*\/)?(out|dist|build|lib)\//, "$1src/").replace(/\.(c|m)?js$/, ".ts");
        if (this.has(src)) { entries.push({ file: src, why: `${why}; built to ${file}` }); continue; }
        if (!/\.(c|m)?js$/.test(file)) continue;
        entries.push({ file, why: `${why} (build output)` });
        continue;
      }
      entries.push({ file, why });
    }
    const seen = new Set<string>();
    this.facts.entryPoints = entries.filter((e) => (seen.has(e.file) ? false : (seen.add(e.file), true))).slice(0, 30);
  }

  /* Phase 3: routes and services */
  private async apis() {
    const routes: RouteFact[] = [];
    const code = this.files.filter((x) => isCode(x.rel) && x.size < 400_000 && !/(^|\/)(tests?|__tests__|spec|fixtures|examples?)\//.test(x.rel) && !/\.(test|spec)\./.test(x.rel)).slice(0, 4000);
    for (const file of code) {
      // File-system routes: Next.js pages/api and app router route handlers.
      const fsRoute = /^(?:.*\/)?(?:src\/)?pages\/api\/(.+)\.(ts|js)x?$/.exec(file.rel) || /^(?:.*\/)?(?:src\/)?app\/(.*)\/route\.(ts|js)$/.exec(file.rel);
      if (fsRoute) routes.push({ method: "ANY", route: "/" + (file.rel.includes("pages/api/") ? "api/" : "") + fsRoute[1].replace(/\/index$/, "").replace(/\[([^\]]+)\]/g, ":$1"), file: file.rel, line: 1 });
      if (routes.length >= 300) break;
      const raw = await readText(this.abs(file.rel));
      if (!raw || !/(get|post|put|patch|delete|use|route|Handle)\s*\(/i.test(raw)) continue;
      const text = stripComments(raw, file.rel);
      for (const p of ROUTE_PATTERNS) {
        p.re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = p.re.exec(text)) && routes.length < 300) routes.push({ method: p.method(m), route: p.route(m), file: file.rel, line: lineOf(text, m.index) });
      }
    }
    const key = (r: RouteFact) => `${r.method} ${r.route} ${r.file}`;
    const seen = new Set<string>();
    this.facts.routes = routes.filter((r) => (seen.has(key(r)) ? false : (seen.add(key(r)), true)));

    const services = new Map<string, string>();
    const dirs = new Set(this.files.map((x) => path.posix.dirname(x.rel)));
    for (const d of dirs) if (SERVICE_DIR.test(d) && d.split("/").length <= 4) services.set(d.split("/").pop()!, d + "/");
    for (const file of this.files) { const m = SERVICE_FILE.exec(file.rel); if (m && services.size < 60) services.set(m[2] + " " + m[3].toLowerCase(), file.rel); }
    for (const rel of this.facts.manifests.filter((m) => /compose\.ya?ml$/.test(m))) {
      const text = (await readText(this.abs(rel))) || "";
      const block = /^services:\s*$([\s\S]*?)(?=^\S|$(?![\s\S]))/m.exec(text);
      if (block) for (const m of block[1].matchAll(/^ {2}([\w.-]+):\s*$/gm)) services.set(`${m[1]} (container)`, rel);
    }
    this.facts.services = [...services].map(([name, where]) => ({ name, where })).slice(0, 60);
  }

  /* Phase 4: scripts, checks, conventions */
  private async scriptsAndChecks() {
    const f = this.facts;
    const pm = this.has("pnpm-lock.yaml") ? "pnpm" : this.has("yarn.lock") ? "yarn" : this.has("bun.lockb") || this.has("bun.lock") ? "bun" : "npm";
    for (const pkg of f.packages) {
      for (const [name, command] of Object.entries(pkg.scripts)) f.scripts.push({ source: pkg.dir ? `${pkg.dir}/package.json` : "package.json", name, command });
      const run = (s: string) => `${pkg.dir ? `cd ${pkg.dir} && ` : ""}${pm} ${s === "test" || s === "start" ? s : `run ${s}`}`;
      for (const s of Object.keys(pkg.scripts)) {
        if (/^test(:|$)/.test(s)) f.checks.push({ kind: "tests", command: run(s) });
        else if (/^(lint|eslint)(:|$)/.test(s)) f.checks.push({ kind: "lint", command: run(s) });
        else if (/^(typecheck|type-check|tsc|check-types|check)(:|$)/.test(s)) f.checks.push({ kind: "type check", command: run(s) });
        else if (/^(build|compile)(:|$)/.test(s)) f.checks.push({ kind: "build", command: run(s) });
      }
    }
    const make = await readText(this.abs("Makefile"));
    if (make) for (const m of make.matchAll(/^([A-Za-z][\w.-]*):(?!=)/gm)) { if (f.scripts.length < 120) f.scripts.push({ source: "Makefile", name: m[1], command: `make ${m[1]}` }); if (/^(test|check|lint)$/.test(m[1])) f.checks.push({ kind: m[1] === "test" ? "tests" : m[1], command: `make ${m[1]}` }); }
    const py = await readText(this.abs("pyproject.toml"));
    if (py) {
      const sec = /^\[(?:project\.scripts|tool\.poetry\.scripts)\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(py);
      if (sec) for (const m of sec[1].matchAll(/^([\w.-]+)\s*=\s*"([^"]+)"/gm)) f.scripts.push({ source: "pyproject.toml", name: m[1], command: m[2] });
      if (/\[tool\.pytest|pytest/.test(py)) f.checks.push({ kind: "tests", command: "pytest" });
      if (/\[tool\.ruff/.test(py)) f.checks.push({ kind: "lint", command: "ruff check ." });
      if (/\[tool\.mypy/.test(py)) f.checks.push({ kind: "type check", command: "mypy ." });
    }
    if (this.has("go.mod")) f.checks.push({ kind: "tests", command: "go test ./..." });
    if (this.has("Cargo.toml")) f.checks.push({ kind: "tests", command: "cargo test" });
    const seen = new Set<string>();
    f.checks = f.checks.filter((c) => (seen.has(c.command) ? false : (seen.add(c.command), true))).slice(0, 20);
    f.scripts = f.scripts.slice(0, 120);

    const conv: string[] = [];
    conv.push(`Package manager: ${pm}${this.has("pnpm-workspace.yaml") || f.packages.some((p) => p.workspaces) ? " (monorepo workspaces)" : ""}`);
    const root = f.packages.find((p) => !p.dir);
    if (root?.type) conv.push(`Modules: ${root.type === "module" ? "ES modules (\"type\": \"module\")" : "CommonJS"}`);
    const tsconfig = await readText(this.abs("tsconfig.json"));
    if (tsconfig) conv.push(`TypeScript${/"strict"\s*:\s*true/.test(tsconfig) ? " strict mode" : ""}${/"module"\s*:\s*"([^"]+)"/.exec(tsconfig)?.[1] ? `, module ${/"module"\s*:\s*"([^"]+)"/.exec(tsconfig)![1]}` : ""}`);
    const lint = this.files.find((x) => /^(\.eslintrc(\.\w+)?|eslint\.config\.\w+|biome\.json|\.ruff\.toml|ruff\.toml)$/.test(x.rel));
    if (lint) conv.push(`Linting configured in ${lint.rel}`);
    const fmt = this.files.find((x) => /^(\.prettierrc(\.\w+)?|prettier\.config\.\w+|\.editorconfig)$/.test(x.rel));
    if (fmt) conv.push(`Formatting configured in ${fmt.rel}`);
    const tests = this.files.filter((x) => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.\w+$|_test\.(go|py)$|^test_.*\.py$/.test(x.rel));
    if (tests.length) {
      const dirs = [...new Set(tests.map((x) => { const m = /^(.*?(?:tests?|__tests__|spec))\//.exec(x.rel); return m ? m[1] + "/" : path.posix.dirname(x.rel) + "/"; }))].slice(0, 4);
      const pattern = tests.some((x) => /\.test\.\w+$/.test(x.rel)) ? "*.test.*" : tests.some((x) => /\.spec\.\w+$/.test(x.rel)) ? "*.spec.*" : tests.some((x) => /_test\.(go|py)$|^test_/.test(x.rel)) ? "test_*/ *_test" : "files in test folders";
      conv.push(`Tests: ${tests.length} files (${pattern}) in ${dirs.join(", ")}`);
    }
    const ci = this.files.filter((x) => /^\.github\/workflows\/.+\.ya?ml$/.test(x.rel)).map((x) => path.posix.basename(x.rel));
    if (ci.length) conv.push(`CI: GitHub Actions (${ci.slice(0, 5).join(", ")})`);
    if (this.has(".env.example") || this.has(".env.sample")) conv.push(`Environment variables documented in ${this.has(".env.example") ? ".env.example" : ".env.sample"}`);
    f.conventions = conv;
  }
}

/** Structural fingerprint: changes when folders, packages, entry points, routes or scripts change (not on ordinary edits). */
export function fingerprint(f: WorkspaceFacts): string {
  const h = createHash("sha256");
  h.update(JSON.stringify([
    f.folders.map((x) => x.path), f.packages.map((p) => [p.dir, p.name, Object.keys(p.scripts), p.deps.length, p.main]),
    f.entryPoints.map((e) => e.file), f.routes.map((r) => `${r.method} ${r.route} ${r.file}`), f.services.map((s) => s.name), f.stack,
  ]));
  return h.digest("hex").slice(0, 16);
}

export function scanWorkspace(root: string, onPhase?: (phase: ScanPhase) => void | Promise<void>) {
  return new WorkspaceScanner(root).scan(onPhase);
}
