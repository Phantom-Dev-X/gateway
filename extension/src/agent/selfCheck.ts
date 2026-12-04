import type { SelfCheckView } from "../shared/protocol";

/**
 * Post-task self-check: compare what a request actually changed (from the change history) with
 * the files of the plan it followed. Missing planned files and changes outside the plan are
 * flagged; your own edits during the request are listed but never flagged for undo.
 */

export interface RecordedChange { path: string; source: string }

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

export function compareWithPlan(plannedFiles: string[], changes: RecordedChange[]): SelfCheckView {
  const planned = [...new Set(plannedFiles.map(norm).filter(Boolean))];
  const plannedSet = new Set(planned);
  const touched = new Set<string>();
  const yours = new Set<string>();
  for (const c of changes) {
    const p = norm(c.path);
    if (c.source === "human") yours.add(p);
    else if (c.source === "ai" || c.source === "external") touched.add(p);
    // "restore" records are undo operations, not new work: neither expected nor unexpected.
  }
  const changed = planned.filter((p) => touched.has(p));
  const missing = planned.filter((p) => !touched.has(p));
  const unexpected = [...touched].filter((p) => !plannedSet.has(p)).sort();
  return { planned, changed, missing, unexpected, yours: [...yours].sort(), ok: !missing.length && !unexpected.length };
}

/** One line for the chat card / the final review prompt. */
export function selfCheckSummary(c: SelfCheckView): string {
  const parts = [`${c.changed.length}/${c.planned.length} planned file${c.planned.length === 1 ? "" : "s"} changed`];
  if (c.missing.length) parts.push(`not changed: ${c.missing.join(", ")}`);
  if (c.unexpected.length) parts.push(`changed outside the plan: ${c.unexpected.join(", ")}`);
  if (c.yours.length) parts.push(`edited by the user meanwhile: ${c.yours.join(", ")}`);
  return parts.join("; ");
}

/** The hidden follow-up message that asks the model to resolve a failed check (sent at most once). */
export function selfCheckPrompt(c: SelfCheckView): string {
  const lines = [
    "[Automatic self-check by Kairo — not written by the user]",
    `Your changes were compared with your accepted plan: ${selfCheckSummary(c)}.`,
  ];
  if (c.missing.length) lines.push(`- For each planned file that was not changed: make the planned change now if it is still needed, or say briefly why it was not needed.`);
  if (c.unexpected.length) lines.push(`- For each file changed outside the plan (usually by a command): check with get_diff whether the change is intended. Explain it, or undo it with undo_changes if it is a mistake.`);
  if (c.yours.length) lines.push(`- Files the user edited meanwhile are theirs: never revert or overwrite those edits.`);
  lines.push("Keep the reply short. Do not repeat work that is already done.");
  return lines.join("\n");
}
