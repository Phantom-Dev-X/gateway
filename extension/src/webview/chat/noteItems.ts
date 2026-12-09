/**
 * Splits one segment of Kairo's working notes into display items: each non-empty line is its own
 * bullet, but a fenced code block (``` or ~~~) stays together as one code item with its
 * indentation and blank lines kept. A fence that is still open (the notes are streaming) becomes a
 * code item marked `open`, so code never flashes up as one bullet per line.
 */
export type NoteItem =
  | { kind: "line"; text: string }
  | { kind: "code"; lang: string; code: string; open: boolean };

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w#+.-]*)\s*$/;

export function parseNoteItems(segment: string): NoteItem[] {
  const items: NoteItem[] = [];
  let code: { fence: string; lang: string; lines: string[] } | null = null;
  for (const raw of String(segment ?? "").split(/\r?\n/)) {
    const fence = FENCE.exec(raw);
    if (code) {
      // Closed by the same kind of fence, at least as long, with no language after it.
      if (fence && !fence[2] && fence[1][0] === code.fence[0] && fence[1].length >= code.fence.length) {
        items.push({ kind: "code", lang: code.lang, code: trimCode(code.lines), open: false });
        code = null;
      } else code.lines.push(raw.replace(/\s+$/, ""));
      continue;
    }
    if (fence) { code = { fence: fence[1], lang: fence[2] || "", lines: [] }; continue; }
    const text = raw.trim();
    if (text) items.push({ kind: "line", text });
  }
  if (code) items.push({ kind: "code", lang: code.lang, code: trimCode(code.lines), open: true });
  // An empty, already-closed fence carries nothing worth showing.
  return items.filter((it) => it.kind === "line" || it.code || it.open);
}

/** Drop blank lines at the start and end, and the indentation every line shares. */
function trimCode(lines: string[]): string {
  let a = 0, b = lines.length;
  while (a < b && !lines[a].trim()) a++;
  while (b > a && !lines[b - 1].trim()) b--;
  const body = lines.slice(a, b);
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
  return body.map((l) => (Number.isFinite(indent) ? l.slice(indent) : l)).join("\n");
}

/** Code longer than this is shown folded to this many lines, with "Show all N lines". */
export const NOTE_CODE_PREVIEW_LINES = 6;

/**
 * Drop a line that repeats an earlier line of the same notes word for word (models sometimes restate
 * "Now let me check …" after a step). Code blocks are always kept.
 */
export function dedupeNoteItems(segments: NoteItem[][]): NoteItem[][] {
  const seen = new Set<string>();
  return segments.map((items) => items.filter((it) => {
    if (it.kind !== "line") return true;
    const key = it.text.toLowerCase().replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
    if (key.length < 12) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }));
}
