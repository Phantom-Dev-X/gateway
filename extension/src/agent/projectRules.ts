import * as fs from "fs";
import * as path from "path";
import { getWorkspaceRoot } from "../host/paths";

/**
 * Project rules: the standing instructions a repository keeps for coding agents
 * (AGENTS.md, CLAUDE.md, .cursorrules, Copilot instructions, Kairo's own .kairo/rules).
 * They carry the conventions, commands and gotchas that make an agent "know" a codebase,
 * so they are injected into the system prompt. Kept short: the research is clear that
 * rules files work best when concise, so the total is capped.
 */

/** Files checked at the workspace root, in priority order. */
export const RULE_FILES = [
  ".kairo/rules.md",
  "AGENTS.md",
  "CLAUDE.md",
  ".github/copilot-instructions.md",
  ".cursorrules",
  ".clinerules",
  ".roorules",
  ".windsurfrules",
];
/** Every *.md file in this folder is also a rule file. */
export const RULE_DIR = ".kairo/rules";
export const RULES_BUDGET = 6000;
const PER_FILE_MAX = 4000;

interface Cached { key: string; text: string }
let cache: Cached | null = null;

function candidates(root: string): string[] {
  const files = RULE_FILES.map((f) => path.join(root, f));
  try {
    const dir = path.join(root, RULE_DIR);
    for (const name of fs.readdirSync(dir).sort()) if (/\.md$/i.test(name)) files.push(path.join(dir, name));
  } catch { /* no rules folder */ }
  return files;
}

/** The rule files as one prompt section, or "" when the project has none. */
export function loadProjectRules(root: string = safeRoot()): string {
  if (!root) return "";
  const found: { rel: string; abs: string; mtime: number; size: number }[] = [];
  for (const abs of candidates(root)) {
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.size > 0) found.push({ rel: path.relative(root, abs).split(path.sep).join("/"), abs, mtime: st.mtimeMs, size: st.size });
    } catch { /* missing */ }
  }
  const key = root + "|" + found.map((f) => `${f.rel}:${f.mtime}:${f.size}`).join(",");
  if (cache && cache.key === key) return cache.text;

  const parts: string[] = [];
  let used = 0;
  const seen = new Set<string>();
  for (const f of found) {
    if (used >= RULES_BUDGET) { parts.push(`(more rule files skipped: read ${f.rel} if needed)`); break; }
    let body = "";
    try { body = fs.readFileSync(f.abs, "utf8").replace(/\r\n/g, "\n").trim(); } catch { continue; }
    if (!body || seen.has(body)) continue; // CLAUDE.md is often a copy of AGENTS.md
    seen.add(body);
    const room = Math.min(PER_FILE_MAX, RULES_BUDGET - used);
    if (body.length > room) body = body.slice(0, room).replace(/\n[^\n]*$/, "") + `\n… (truncated — read_file ${f.rel} for the rest)`;
    parts.push(`## ${f.rel}\n${body}`);
    used += body.length;
  }
  const text = parts.length
    ? `<project_rules>\nThe repository's own instructions for coding agents. Follow them; they override general habits (but not the user's direct requests or safety rules).\n\n${parts.join("\n\n")}\n</project_rules>`
    : "";
  cache = { key, text };
  return text;
}

function safeRoot(): string {
  try { return getWorkspaceRoot(); } catch { return ""; }
}
