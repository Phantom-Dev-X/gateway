import * as fs from "fs";
import * as path from "path";

/**
 * How to verify a change in this project: the command(s) that must pass after Kairo changes code,
 * before it may say the work is done. Kept in .kairo/verify.txt (one command per line) so the user
 * can read and edit it.
 * - Found automatically: the project's own build script (package.json "build"; else a type check
 *   script; Cargo/Go builds; a TypeScript project's tsc), written to the file at the first code
 *   change. `npm run <script>` runs the script whatever the package manager.
 * - Nothing to build (a bot, a script folder): the AI works out a check that proves the change
 *   works and exits by itself, runs it with "verify": true, and Kairo saves it when it passes.
 */

export const VERIFY_FILE = ".kairo/verify.txt";

export interface VerifyInfo {
  commands: string[];
  /** file = read from .kairo/verify.txt; detected = found now (written at the first code change); none = unknown. */
  source: "file" | "detected" | "none";
}

const HEADER = [
  "# Kairo: how to check a change in this project.",
  "# After Kairo changes code, every command below must pass before it may say the work is done.",
  "# One command per line; lines starting with # are ignored. Edit this file to change the check.",
];

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function exists(root: string, rel: string): boolean {
  try { return fs.existsSync(path.join(root, rel)); } catch { return false; }
}

/** The commands in .kairo/verify.txt, or null when there is no such file. */
export function readVerifyFile(root: string): string[] | null {
  let text: string;
  try { text = fs.readFileSync(path.join(root, VERIFY_FILE), "utf8"); } catch { return null; }
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).slice(0, 5);
}

/** The project's own check, found from its files ([] when there is nothing to build). */
export function detectVerify(root: string): string[] {
  const pkg = readJson(path.join(root, "package.json"));
  const scripts: Record<string, unknown> = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  const has = (name: string) => typeof scripts[name] === "string" && String(scripts[name]).trim().length > 0;
  // Yarn Plug'n'Play has no node_modules for npm to run the script with.
  const run = (name: string) => `${exists(root, ".pnp.cjs") ? "yarn" : "npm"} run ${name}`;
  if (has("build")) return [run("build")];
  for (const name of ["typecheck", "type-check", "check-types", "tsc", "compile", "check"]) if (has(name)) return [run(name)];
  if (exists(root, "Cargo.toml")) return ["cargo build"];
  if (exists(root, "go.mod")) return ["go build ./..."];
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  if (exists(root, "tsconfig.json") && deps.typescript) {
    // A tsconfig.json that only points to other configs ("files": [] + references) makes a bare
    // `tsc` check nothing: only `tsc -b` follows the references.
    const raw = (() => { try { return fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"); } catch { return ""; } })();
    return [/"references"\s*:/.test(raw) ? "npx tsc -b" : "npx tsc --noEmit"];
  }
  return [];
}

const JS_FILE = /\.(m?js|cjs)$/i;
const TS_FILE = /\.(ts|tsx|mts|cts)$/i;

/**
 * A check for projects that have no build system at all — a hand-written site, a folder of pages.
 *
 * Nothing here can type-check JSX without TypeScript installed, so the honest answers are: use the
 * TypeScript that IS installed if there is one, otherwise `node --check` every changed JavaScript
 * file (that catches syntax errors: a missing brace, a stray comma, a broken template literal).
 * Returns "" when there is nothing truthful to run.
 */
export function fallbackCheckCommand(root: string, changed: string[]): string {
  const files = [...new Set(changed.map((f) => String(f || "").replace(/\\/g, "/").trim()).filter(Boolean))];
  const js = files.filter((f) => JS_FILE.test(f) && f === path.basename(f) ? true : JS_FILE.test(f));
  const ts = files.filter((f) => TS_FILE.test(f));
  const hasLocalTsc = exists(root, "node_modules/typescript/bin/tsc") || exists(root, "node_modules/.bin/tsc");
  if ((ts.length || js.length) && hasLocalTsc) return "npx --no-install tsc --noEmit";
  if (js.length) return js.slice(0, 12).map((f) => `node --check ${JSON.stringify(f)}`).join(" && ");
  if (ts.length) {
    // No TypeScript in the project: say so rather than pretend something checked it.
    return "";
  }
  return "";
}

/** What to verify with: the saved file first, else what the project's files show. */
export function loadVerify(root: string): VerifyInfo {
  if (!root) return { commands: [], source: "none" };
  const saved = readVerifyFile(root);
  if (saved) return { commands: saved, source: saved.length ? "file" : "none" };
  const found = detectVerify(root);
  return found.length ? { commands: found, source: "detected" } : { commands: [], source: "none" };
}

/** A command that proves nothing (echo, true, exit 0…): never saved as the project's check. */
export function isTrivialCheck(command: string): boolean {
  const c = command.trim();
  return !c || /^(echo|printf|true|:|exit\s+0|cd|ls|dir|pwd|cat|type|rem|#)\b/i.test(c) || c.length < 4;
}

/** Write .kairo/verify.txt. `why`: one comment line (who chose it and why). */
export function saveVerify(root: string, commands: string[], why: string): boolean {
  try {
    const file = path.join(root, VERIFY_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [...HEADER, `# ${why.replace(/\s+/g, " ").trim()}`, "", ...commands, ""].join("\n"), "utf8");
    return true;
  } catch { return false; }
}

/** `npm run build`, `pnpm build`, `yarn run build`, `bun run build` → { dir, script } (null for anything else). */
function scriptOf(part: string): { dir: string; script: string } | null {
  let p = part.trim().replace(/\s+/g, " ");
  let dir = "";
  const cd = /^cd ("[^"]+"|'[^']+'|\S+) && (.+)$/.exec(p);
  if (cd) { dir = cd[1].replace(/^["']|["']$/g, "").replace(/\\/g, "/").replace(/\/+$/, ""); p = cd[2]; }
  const m = /^(?:npm|pnpm|yarn|bun)(?: run| run-script)? ([\w:.-]+)$/.exec(p);
  if (!m || ["install", "i", "add", "ci", "exec", "dlx", "x"].includes(m[1])) return null;
  return { dir, script: m[1] };
}

/**
 * Which of the project's verify commands this command ran: the same command, or the same package
 * script through another package manager (pnpm build = npm run build), also inside a && chain.
 * "cd web && npm run build" is one unit (it builds web/, not the root).
 */
export function verifyHits(command: string, verify: string[]): string[] {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ");
  const unitsOf = (c: string) => {
    const parts = c.split(/\s*&&\s*/).map(norm).filter(Boolean);
    const units: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      if (/^cd \S/.test(parts[i]) && i + 1 < parts.length) { units.push(`${parts[i]} && ${parts[i + 1]}`); i++; }
      else units.push(parts[i]);
    }
    return units;
  };
  const units = unitsOf(command);
  return verify.filter((v) => {
    const nv = norm(v);
    if (norm(command) === nv || units.includes(nv)) return true;
    const sv = scriptOf(nv);
    return !!sv && units.some((u) => { const s = scriptOf(u); return !!s && s.script === sv.script && s.dir === sv.dir; });
  });
}
