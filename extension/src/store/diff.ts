import { createTwoFilesPatch, diffLines, structuredPatch } from "diff";

export const MAX_DIFF_BYTES = 1024 * 1024;

export function isProbablyText(buf: Buffer | null): boolean {
  if (!buf) return true;
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

/** Lines added/removed between two versions (0/0 for binary or very large files), plus the changed text (capped) for indexing. */
export function lineStats(before: Buffer | null, after: Buffer | null): { added: number; removed: number; changed: string } {
  if (!isProbablyText(before) || !isProbablyText(after)) return { added: 0, removed: 0, changed: "" };
  if ((before?.length || 0) > MAX_DIFF_BYTES || (after?.length || 0) > MAX_DIFF_BYTES) return { added: 0, removed: 0, changed: "" };
  let added = 0, removed = 0, changed = "";
  for (const part of diffLines(before?.toString("utf8") ?? "", after?.toString("utf8") ?? "")) {
    if (part.added) added += part.count || 0;
    else if (part.removed) removed += part.count || 0;
    else continue;
    if (changed.length < 20000) changed += part.value.slice(0, 20000 - changed.length);
  }
  return { added, removed, changed };
}

/** A unified diff the model can read. */
export function unifiedDiff(file: string, before: Buffer | null, after: Buffer | null, maxChars = 12000): string {
  if (!isProbablyText(before) || !isProbablyText(after)) return `Binary file ${file} ${before ? (after ? "changed" : "deleted") : "created"}.`;
  if ((before?.length || 0) > MAX_DIFF_BYTES || (after?.length || 0) > MAX_DIFF_BYTES) return `${file}: too large to diff.`;
  const patch = createTwoFilesPatch(before ? `a/${file}` : "/dev/null", after ? `b/${file}` : "/dev/null", before?.toString("utf8") ?? "", after?.toString("utf8") ?? "", "", "", { context: 3 });
  const body = patch.split("\n").slice(1).join("\n").replace(/^((?:---|\+\+\+) .*?)\t$/gm, "$1"); // drop the "====" banner and header tabs
  return body.length > maxChars ? `${body.slice(0, maxChars)}\n… [diff truncated; ask for a single file or a smaller range]` : body;
}

export interface DiffRow { left?: { n: number; text: string; removed?: boolean }; right?: { n: number; text: string; added?: boolean }; gap?: boolean }

/** Side-by-side rows for the diff view: changed lines paired, unchanged context kept short. */
export function sideBySide(before: Buffer | null, after: Buffer | null, context = 3, maxRows = 1500): { rows: DiffRow[]; binary?: boolean; tooLarge?: boolean } {
  if (!isProbablyText(before) || !isProbablyText(after)) return { rows: [], binary: true };
  if ((before?.length || 0) > MAX_DIFF_BYTES || (after?.length || 0) > MAX_DIFF_BYTES) return { rows: [], tooLarge: true };
  const patch = structuredPatch("a", "b", before?.toString("utf8") ?? "", after?.toString("utf8") ?? "", "", "", { context });
  const rows: DiffRow[] = [];
  for (const [hi, h] of patch.hunks.entries()) {
    if (hi > 0 || h.oldStart > 1) rows.push({ gap: true });
    let ln = h.oldStart, rn = h.newStart;
    let removed: { n: number; text: string }[] = [];
    let added: { n: number; text: string }[] = [];
    const flush = () => {
      const n = Math.max(removed.length, added.length);
      for (let i = 0; i < n; i++) rows.push({ left: removed[i] ? { ...removed[i], removed: true } : undefined, right: added[i] ? { ...added[i], added: true } : undefined });
      removed = []; added = [];
    };
    for (const line of h.lines) {
      const tag = line[0], text = line.slice(1);
      if (tag === "\\") continue;
      if (tag === "-") removed.push({ n: ln++, text });
      else if (tag === "+") added.push({ n: rn++, text });
      else { flush(); rows.push({ left: { n: ln++, text }, right: { n: rn++, text } }); }
    }
    flush();
    if (rows.length > maxRows) { rows.length = maxRows; rows.push({ gap: true }); break; }
  }
  return { rows };
}
