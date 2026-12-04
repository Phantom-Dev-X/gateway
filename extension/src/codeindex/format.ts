import type { ChunkHit, CodeIndex, GrepResult, SymbolHit } from "./codeIndex";
import type { CodeSymbol } from "./symbols";
import { ContextOpts, OUTPUT_BUDGET, enclosingFor, hitRange, mergeRanges, renderRange } from "./context";

/**
 * Tool output for the index searches. Written for the model: every result carries an exact
 * path:line range it can pass straight to read_file, and a miss turns into the closest
 * alternatives in the same reply instead of costing another round-trip.
 */

const range = (a: number, b: number) => (a === b ? `${a}` : `${a}-${b}`);
export const symbolLabel = (s: CodeSymbol) => `${s.kind} ${s.container && s.kind === "method" ? `${s.container}.` : ""}${s.name}`;

/** Where formatGrep gets file text and symbols: the index, or the disk (ripgrep / walk fallback). */
export interface TextSource {
  content(rel: string): Promise<{ text: string; starts: Uint32Array } | null>;
  symbols(rel: string, text: string): CodeSymbol[];
}

export function indexSource(index: CodeIndex): TextSource {
  return { content: (rel) => index.content(rel), symbols: (rel) => index.symbolsOf(rel) };
}

export async function formatGrep(src: TextSource, r: GrepResult, query: string, where: string, ctx?: ContextOpts | null): Promise<string> {
  const shown = r.hits;
  const byFile = new Map<string, typeof shown>();
  for (const h of shown) { if (!byFile.has(h.rel)) byFile.set(h.rel, []); byFile.get(h.rel)!.push(h); }

  if (r.mode === "fuzzy") {
    const best = shown[0];
    const content = await src.content(best.rel);
    const lines: string[] = [];
    if (content) {
      const text = content.text.split(/\r?\n/);
      let s0 = best.line, e0 = Math.min(best.endLine, best.line + 39);
      if (ctx) {
        const r0 = hitRange(text, src.symbols(best.rel, content.text), best.line, best.endLine, ctx);
        s0 = r0.start; e0 = r0.end;
      }
      const budget = { left: OUTPUT_BUDGET };
      const out = renderRange(text, { start: s0, end: e0 }, budget);
      lines.push(out.text);
      if (out.cutAt) lines.push(`…[output limit — continue with read_file start_line ${out.cutAt}]`);
    }
    const others = shown.slice(1).map((h) => `  ${h.rel}:${range(h.line, h.endLine)} (${Math.round((h.score || 0) * 100)}% of lines match)`);
    return `No exact match for that text${where}, even ignoring whitespace. Closest block: ${best.rel}:${range(best.line, best.endLine)} (${Math.round((best.score || 0) * 100)}% of lines match). Its current text:\n${lines.join("\n")}` +
      (others.length ? `\nOther candidates:\n${others.join("\n")}` : "") +
      `\nUse this current text (without the line-number prefixes) if you need an exact target.`;
  }

  const head =
    r.mode === "whitespace" ? `${r.total} match${r.total === 1 ? "" : "es"} in ${r.files} file${r.files === 1 ? "" : "s"} (matched ignoring whitespace/indentation differences):` :
    r.mode === "words" ? `No exact match for the whole text${where}. ${r.total} line${r.total === 1 ? "" : "s"} in ${r.files} file${r.files === 1 ? "" : "s"} contain all of its words:` :
    `${r.total} match${r.total === 1 ? "" : "es"} in ${r.files} file${r.files === 1 ? "" : "s"}:`;
  const body: string[] = [];
  const unexpanded: string[] = [];
  const budget = { left: OUTPUT_BUDGET };
  for (const [rel, hits] of byFile) {
    const content = await src.content(rel);
    const symbols = content ? src.symbols(rel, content.text) : [];
    if (ctx && content) {
      // The code around each hit (or its whole function / class / file), merged per file.
      const lines = content.text.split(/\r?\n/);
      const ranges = mergeRanges(hits.map((h) => hitRange(lines, symbols, h.line, h.endLine, ctx)));
      let first = true;
      for (const rg of ranges) {
        if (budget.left < 200) { for (const l of rg.hits || []) unexpanded.push(`${rel}:${l}`); continue; }
        const hitLines = [...new Set(rg.hits || [])].sort((a, b) => a - b);
        body.push(`${first ? `${rel}\n` : ""}── ${rel}:${range(rg.start, rg.end)}${rg.note ? ` (${rg.note})` : ""} — match${hitLines.length === 1 ? "" : "es"} at line${hitLines.length === 1 ? "" : "s"} ${hitLines.join(", ")}`);
        first = false;
        const out = renderRange(lines, rg, budget);
        body.push(out.text);
        if (out.cutAt) body.push(`…[output limit — continue with read_file {"path":"${rel}","start_line":${out.cutAt},"end_line":${rg.end}}]`);
      }
      continue;
    }
    body.push(rel);
    let lastSym: CodeSymbol | undefined;
    for (const h of hits) {
      const sym = enclosingFor(symbols, h.line, h.line, "label");
      const label = sym && sym !== lastSym ? `   ⟨in ${symbolLabel(sym)} ${range(sym.line, sym.endLine)}⟩` : "";
      lastSym = sym;
      body.push(`  ${range(h.line, h.endLine)}: ${h.text}${label}`);
    }
  }
  let tail = "";
  if (unexpanded.length) tail += `\n[Not expanded (output limit): ${unexpanded.slice(0, 30).join(", ")}${unexpanded.length > 30 ? ", …" : ""} — ask for fewer lines or narrow the search]`;
  const hidden = r.total - shown.length;
  if (hidden > 0) tail += `\n…${hidden} more match${hidden === 1 ? "" : "es"}${r.moreFiles.length ? ` (also in: ${r.moreFiles.slice(0, 12).join(", ")}${r.moreFiles.length > 12 ? ", …" : ""})` : ""} — narrow with dir/glob or a more specific query.`;
  if (r.timedOut) tail += `\n[search stopped early after scanning ${r.scanned} files — narrow with dir or glob]`;
  return `${head}\n${body.join("\n")}${tail}`;
}

/** A miss: suggest similar symbol names, file names and related code so the next call can hit. */
export async function formatMiss(index: CodeIndex, query: string, where: string, scanned: number): Promise<string> {
  const lines = [`No matches for ${JSON.stringify(query.length > 200 ? query.slice(0, 200) + "…" : query)}${where} (searched ${scanned} indexed files).`];
  const ident = (query.match(/[A-Za-z_$][\w$]{2,}/g) || []).sort((a, b) => b.length - a.length)[0];
  if (ident) {
    const syms = index.findSymbols(ident, { limit: 4 }).filter((s) => s.score >= 20);
    if (syms.length) lines.push(`Similar definitions:\n${syms.map((s) => `  ${symbolLabel(s.symbol)} — ${s.rel}:${range(s.symbol.line, s.symbol.endLine)}`).join("\n")}`);
  }
  const chunks = await index.searchChunks(query, { limit: 3 });
  if (chunks.length) lines.push(`Related code (by words):\n${chunks.map((c) => `  ${c.rel}:${range(c.start, c.end)}${c.symbol ? ` ${symbolLabel(c.symbol)}` : ""}`).join("\n")}`);
  if (lines.length === 1) lines.push("Try a shorter, more distinctive part (e.g. just the identifier), or search_code with descriptive words.");
  return lines.join("\n");
}

export async function formatSymbols(index: CodeIndex, hits: SymbolHit[], query: string, includeCode: boolean | undefined, files: { rel: string; score: number }[]): Promise<string> {
  const out: string[] = [];
  if (hits.length) {
    const exact = hits.filter((h) => h.score >= 90);
    out.push(`${hits.length} definition${hits.length === 1 ? "" : "s"} matching ${JSON.stringify(query)}${exact.length ? "" : " (no exact name match — closest names)"}:`);
    hits.forEach((h, i) => out.push(`${i + 1}. ${symbolLabel(h.symbol)} — ${h.rel}:${range(h.symbol.line, h.symbol.endLine)}\n   ${h.symbol.signature}`));
    // The code of a clear best match comes along (saves a read_file round-trip).
    const top = hits[0];
    const clear = top.score >= 90 && (hits.length === 1 || top.score - hits[1].score >= 8 || exact.length === 1);
    const len = top.symbol.endLine - top.symbol.line + 1;
    if (includeCode !== false && (includeCode || clear) && len <= (includeCode ? 400 : 150)) {
      const content = await index.content(top.rel);
      if (content) {
        const text = content.text.split(/\r?\n/);
        const body: string[] = [];
        for (let l = top.symbol.line; l <= top.symbol.endLine; l++) body.push(`${l}\t${text[l - 1] ?? ""}`);
        out.push(`\nCode of #1 (${top.rel}:${range(top.symbol.line, top.symbol.endLine)}):\n${body.join("\n")}`);
      }
    } else if (len > 150 && clear) out.push(`\n#1 is ${len} lines — read_file it with start_line/end_line for the part you need.`);
  }
  if (files.length && (!hits.length || /[./\\]/.test(query))) {
    out.push(`${out.length ? "\n" : ""}Files named like ${JSON.stringify(query)}:\n${files.map((f) => `  ${f.rel}`).join("\n")}`);
  }
  if (!out.length) out.push(`No definitions or files matching ${JSON.stringify(query)}. Try search_files for usages or search_code with descriptive words.`);
  return out.join("\n");
}

export function formatChunks(hits: ChunkHit[], query: string): string {
  if (!hits.length) return `No indexed code matches ${JSON.stringify(query)}. Try other words (identifiers, error messages, domain terms) or search_files for exact text.`;
  const out = [`Top ${hits.length} code location${hits.length === 1 ? "" : "s"} for ${JSON.stringify(query)} (ranked by matching words):`];
  hits.forEach((h, i) => {
    out.push(`${i + 1}. ${h.rel}:${range(h.start, h.end)}${h.symbol ? ` — ${symbolLabel(h.symbol)}` : ""}`);
    for (const p of h.preview) out.push(`   ${p.line}: ${p.text}`);
  });
  out.push("Read a location with read_file (start_line/end_line) before relying on it.");
  return out.join("\n");
}

/** Outline of a file from its symbols, for read_file on long files. */
export function formatOutline(symbols: CodeSymbol[], fromLine: number, max = 60): string {
  const rows = symbols.filter((s) => s.line >= fromLine && s.kind !== "variable").slice(0, max);
  return rows.map((s) => `  L${range(s.line, s.endLine)}: ${s.kind === "section" ? s.signature : `${symbolLabel(s)}${s.signature.length < 100 ? ` — ${s.signature}` : ""}`}`).join("\n");
}
