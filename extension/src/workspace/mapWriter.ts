import type { WorkspaceFacts } from "./scanner";
import type { MapSummaryView } from "../shared/protocol";
export type { MapSummaryView };

/** The AI-written part of the map: a short overview and one line per feature area. Optional. */
export interface MapNarrative {
  overview: string;
  areas: { path: string; purpose: string }[];
  notes: string[];
  model?: string;
  writtenAt: number;
}

const GUESS: [RegExp, string][] = [
  [/(^|\/)(tests?|__tests__|spec|e2e)$/i, "Tests"], [/(^|\/)docs?$/i, "Documentation"], [/(^|\/)(public|static|assets|media)$/i, "Static assets"],
  [/(^|\/)scripts?$/i, "Helper scripts"], [/(^|\/)routes?$/i, "HTTP route handlers"], [/(^|\/)(api|endpoints)$/i, "API layer"],
  [/(^|\/)components?$/i, "UI components"], [/(^|\/)(pages|views|screens)$/i, "Pages / views"], [/(^|\/)(hooks)$/i, "React hooks"],
  [/(^|\/)(utils?|helpers|lib|common|shared)$/i, "Shared utilities"], [/(^|\/)(config|settings)$/i, "Configuration"], [/(^|\/)(models?|entities|schemas?)$/i, "Data models"],
  [/(^|\/)(services?)$/i, "Services / business logic"], [/(^|\/)(middlewares?)$/i, "Middleware"], [/(^|\/)(store|state|redux)$/i, "State management"],
  [/(^|\/)(styles?|css|theme)$/i, "Styles"], [/(^|\/)(types?|typings|interfaces)$/i, "Type definitions"], [/(^|\/)(migrations?)$/i, "Database migrations"],
  [/(^|\/)(cli|bin|cmd)$/i, "Command-line entry points"], [/(^|\/)(workers?|jobs|queues?)$/i, "Background jobs"], [/(^|\/)\.github$/i, "GitHub workflows and templates"],
  [/(^|\/)(data|fixtures)$/i, "Data files"], [/(^|\/)(releases?)$/i, "Release artifacts"], [/(^|\/)(examples?|samples?)$/i, "Examples"],
  [/(^|\/)(webview|ui|frontend|client|web)$/i, "Frontend / UI"], [/(^|\/)(server|backend)$/i, "Backend / server"], [/(^|\/)src$/i, "Source code"],
];
export const guessPurpose = (dir: string) => GUESS.find(([re]) => re.test(dir))?.[1] ?? "";

const date = (ts: number) => new Date(ts).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const code = (s: string) => "`" + s.replace(/`/g, "'") + "`";
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

/** The single prompt that asks a model for the narrative, built only from verified facts. */
export function narrativeMessages(f: WorkspaceFacts, rootName: string) {
  const folders = f.folders.slice(0, 50).map((d) => `${d.path}/ (${d.files} files${d.languages.length ? `, ${d.languages.join("/")}` : ""})${d.sample.length ? ` e.g. ${d.sample.join(", ")}` : ""}`).join("\n");
  const pkgs = f.packages.slice(0, 10).map((p) => `${p.dir || "."}: ${p.name || "(unnamed)"}${p.description ? ` — ${p.description}` : ""}; deps: ${p.deps.slice(0, 25).join(", ")}`).join("\n");
  const facts = [
    `Workspace: ${rootName} (${f.fileCount} files)`,
    `Stack: ${f.stack.join(", ") || "unknown"}`,
    `Languages: ${f.languages.map((l) => `${l.name} ${l.files}`).join(", ")}`,
    `Top-level files: ${f.topFiles.join(", ")}`,
    `Folders:\n${folders}`,
    pkgs && `Packages:\n${pkgs}`,
    f.entryPoints.length && `Entry points:\n${f.entryPoints.slice(0, 15).map((e) => `${e.file} — ${e.why}`).join("\n")}`,
    f.routes.length && `Routes (${f.routes.length}):\n${f.routes.slice(0, 40).map((r) => `${r.method} ${r.route} — ${r.file}`).join("\n")}`,
    f.services.length && `Services: ${f.services.slice(0, 25).map((s) => `${s.name} (${s.where})`).join(", ")}`,
    f.readme && `README (excerpt):\n${f.readme.slice(0, 2000)}`,
  ].filter(Boolean).join("\n\n");
  return [
    {
      role: "system",
      content:
        "You write the overview section of a workspace map: a handoff guide that helps a developer or another AI find their way around a codebase. " +
        "Use ONLY the facts given. Do not invent files, folders, features or technologies. Be concrete and brief. Reply with JSON only, no prose, no code fences.",
    },
    {
      role: "user",
      content:
        `${facts}\n\nReturn exactly this JSON shape:\n{"overview": "2-4 plain sentences: what this project is and does, and how its main parts fit together",\n` +
        ` "areas": [{"path": "one of the folders listed above", "purpose": "one short line: what lives there"}],\n` +
        ` "notes": ["0-4 short practical notes a newcomer should know (only if the facts support them)"]}\n` +
        `Cover the 6-15 most important folders in "areas".`,
    },
  ];
}

/** Parses and validates the model's JSON: unknown folders and empty lines are dropped. */
export function parseNarrative(text: string, f: WorkspaceFacts, model?: string): MapNarrative | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^\s*\*\[[^\]]*\]\*\s*/, "");
  const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let raw: any;
  try { raw = JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
  const overview = typeof raw?.overview === "string" ? raw.overview.trim().slice(0, 1200) : "";
  if (!overview) return null;
  const known = new Set(f.folders.map((d) => d.path));
  const areas = (Array.isArray(raw.areas) ? raw.areas : [])
    .map((a: any) => ({ path: String(a?.path || "").trim().replace(/\/+$/, "").replace(/^\.\//, ""), purpose: String(a?.purpose || "").trim().slice(0, 200) }))
    .filter((a: any) => a.purpose && known.has(a.path))
    .slice(0, 20);
  const notes = (Array.isArray(raw.notes) ? raw.notes : []).map((n: any) => String(n || "").trim().slice(0, 240)).filter(Boolean).slice(0, 4);
  return { overview, areas, notes, model, writtenAt: Date.now() };
}

function overviewText(f: WorkspaceFacts, n?: MapNarrative | null) {
  if (n?.overview) return n.overview;
  const root = f.packages.find((p) => !p.dir);
  if (root?.description) return root.description;
  const para = f.readme.split(/\n\s*\n/).map((p) => p.replace(/^#+\s.*$/gm, "").trim()).find((p) => p.length > 40);
  return para ? para.slice(0, 600) : "No description found — see the structure below.";
}

function areaRows(f: WorkspaceFacts, n?: MapNarrative | null) {
  const purposes = new Map((n?.areas || []).map((a) => [a.path, a.purpose]));
  // Show top-level folders, plus inner folders that the narrative described or that are big.
  return f.folders
    .filter((d) => !d.path.includes("/") || purposes.has(d.path) || d.files >= 8)
    .map((d) => ({ ...d, purpose: purposes.get(d.path) || guessPurpose(d.path) }));
}

export function summarize(f: WorkspaceFacts, n: MapNarrative | null | undefined, createdAt: number, updatedAt: number): MapSummaryView {
  return {
    createdAt, updatedAt, files: f.fileCount, folders: f.folders.filter((d) => !d.path.includes("/")).length,
    areas: n?.areas.length || areaRows(f, n).filter((r) => r.purpose).length, entryPoints: f.entryPoints.length, firstEntry: f.entryPoints[0]?.file,
    routes: f.routes.filter((r) => r.method !== "USE").length, services: f.services.length, scripts: f.scripts.length,
    testCommand: f.checks.find((c) => c.kind === "tests")?.command, stack: f.stack.slice(0, 8), aiWritten: !!n,
  };
}

/** Full Markdown map: the saved file and the export. */
export function renderMap(f: WorkspaceFacts, n: MapNarrative | null | undefined, rootName: string): string {
  const out: string[] = [];
  out.push(`# Workspace map — ${rootName}`, "");
  out.push(`_Generated by Kairo on ${date(f.scannedAt)} from a read-only scan of ${f.fileCount}${f.truncated ? "+" : ""} files${n ? `; overview written by ${n.model || "AI"} from the scan` : ""}. Paths are relative to the workspace root._`, "");
  out.push("## Overview", "", overviewText(f, n), "");
  if (f.stack.length) out.push(`**Tech stack:** ${f.stack.join(", ")}  `);
  if (f.languages.length) out.push(`**Languages:** ${f.languages.map((l) => `${l.name} (${l.files})`).join(", ")}`);
  out.push("");

  out.push("## Structure and feature areas", "", "| Folder | Files | What it's for |", "|---|---|---|");
  for (const r of areaRows(f, n)) out.push(`| ${code(r.path + "/")} | ${r.files} | ${cell(r.purpose || (r.languages.length ? r.languages.join(", ") : ""))} |`);
  if (f.topFiles.length) out.push("", `Top-level files: ${f.topFiles.slice(0, 25).map(code).join(", ")}`);
  out.push("");

  out.push("## Entry points", "");
  if (f.entryPoints.length) for (const e of f.entryPoints) out.push(`- ${code(e.file)} — ${e.why}`);
  else out.push("- None detected.");
  out.push("");

  out.push("## APIs and services", "");
  const routes = f.routes.filter((r) => r.method !== "USE");
  const mounts = f.routes.filter((r) => r.method === "USE");
  if (routes.length) {
    out.push(`### Routes (${routes.length})`, "", "| Method | Route | Where |", "|---|---|---|");
    for (const r of routes.slice(0, 80)) out.push(`| ${r.method} | ${code(r.route)} | ${code(`${r.file}:${r.line}`)} |`);
    if (routes.length > 80) out.push("", `…and ${routes.length - 80} more (search the code for the rest).`);
    out.push("");
  }
  if (mounts.length) { out.push("### Mounted routers / middleware", ""); for (const r of mounts.slice(0, 25)) out.push(`- ${code(r.route)} in ${code(`${r.file}:${r.line}`)}`); out.push(""); }
  if (f.services.length) { out.push("### Services and background work", ""); for (const s of f.services.slice(0, 40)) out.push(`- ${s.name} — ${code(s.where)}`); out.push(""); }
  if (!routes.length && !mounts.length && !f.services.length) out.push("No HTTP routes or service modules detected.", "");

  out.push("## Scripts and checks", "");
  if (f.checks.length) { out.push("### Verify a change", ""); for (const c of f.checks) out.push(`- ${c.kind}: ${code(c.command)}`); out.push(""); }
  if (f.scripts.length) {
    out.push("### Scripts", "", "| Script | Command | Defined in |", "|---|---|---|");
    for (const s of f.scripts.slice(0, 60)) out.push(`| ${code(s.name)} | ${code(s.command.slice(0, 120))} | ${s.source} |`);
    out.push("");
  }
  if (!f.checks.length && !f.scripts.length) out.push("No scripts detected.", "");

  out.push("## Conventions", "");
  for (const c of f.conventions) out.push(`- ${c}`);
  for (const note of n?.notes || []) out.push(`- ${note}`);
  if (!f.conventions.length && !n?.notes.length) out.push("- Nothing specific detected.");
  out.push("", "---", "_Handoff: this map is context, not a spec. Verify details in the code before changing it._", "");
  return out.join("\n");
}

/** Compact version for Kairo's system prompt (bounded size). */
export function compactMap(f: WorkspaceFacts, n: MapNarrative | null | undefined, maxChars = 5000): string {
  const lines: string[] = [];
  lines.push(overviewText(f, n).slice(0, 700));
  if (f.stack.length) lines.push(`Stack: ${f.stack.join(", ")}`);
  const areas = areaRows(f, n).filter((r) => r.purpose).slice(0, 18);
  if (areas.length) lines.push(`Areas: ${areas.map((a) => `${a.path}/ — ${a.purpose}`).join("; ")}`);
  if (f.entryPoints.length) lines.push(`Entry points: ${f.entryPoints.slice(0, 8).map((e) => `${e.file} (${e.why})`).join("; ")}`);
  const routes = f.routes.filter((r) => r.method !== "USE");
  if (routes.length) {
    const byFile = new Map<string, string[]>();
    for (const r of routes) { const l = byFile.get(r.file) || []; l.push(`${r.method} ${r.route}`); byFile.set(r.file, l); }
    lines.push(`Routes (${routes.length}): ${[...byFile].slice(0, 10).map(([file, rs]) => `${file}: ${rs.slice(0, 6).join(", ")}${rs.length > 6 ? ` +${rs.length - 6}` : ""}`).join(" | ")}`);
  }
  if (f.services.length) lines.push(`Services: ${f.services.slice(0, 12).map((s) => s.where).join(", ")}`);
  if (f.checks.length) lines.push(`Checks: ${f.checks.slice(0, 6).map((c) => `${c.kind} → ${c.command}`).join("; ")}`);
  if (f.conventions.length || n?.notes.length) lines.push(`Conventions: ${[...f.conventions, ...(n?.notes || [])].slice(0, 8).join("; ")}`);
  let text = lines.join("\n");
  if (text.length > maxChars) text = text.slice(0, maxChars - 1) + "…";
  return text;
}

/** One section of the Markdown map ("entry points", "routes"…), for the workspace_map tool. */
export function mapSection(markdown: string, query: string): string | null {
  const q = query.toLowerCase().trim();
  if (!q) return null;
  const parts = markdown.split(/^(?=## )/m);
  const hit = parts.find((p) => p.slice(0, p.indexOf("\n")).toLowerCase().includes(q));
  return hit ? hit.trim() : null;
}
