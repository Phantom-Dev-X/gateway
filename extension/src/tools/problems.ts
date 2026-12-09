/**
 * The editor's own error list (the red squiggles / Problems panel), for the AI.
 *
 * After every file edit Kairo reads the language server's errors for that file, like IDE agents
 * do, and adds them to the edit's result: the AI sees "this edit added 2 errors" immediately
 * instead of only at the next full build. get_problems reads the list on demand.
 *
 * Everything that talks to VS Code goes through DiagnosticsApi, so the logic is testable.
 */
import * as path from "path";

export interface Problem { line: number; col: number; severity: "error" | "warning"; message: string; code?: string; source?: string }

export interface DiagnosticsApi {
  /** Problems of one file (absolute path). */
  get(abs: string): Problem[];
  /** Every file with problems (absolute paths). */
  all(): { abs: string; problems: Problem[] }[];
  /** Called with the absolute paths whose problems changed. */
  onChange(listener: (files: string[]) => void): { dispose(): void };
  /** Make sure the language server knows the file (open it in the background). */
  open(abs: string): Promise<void>;
  /** Whether the editor has the file open (so its problems are current). */
  isOpen?(abs: string): boolean;
  /** The text of one line (1-based), when available. */
  lineText?(abs: string, line: number): string | undefined;
}

/** Files a language server usually checks. Waiting for a report only makes sense for these. */
const CHECKED = /\.(m?[jt]sx?|c[jt]s|vue|svelte|astro|py|go|rs|java|kt|kts|cs|php|dart|rb|swift|c|cc|cpp|cxx|h|hpp|json|jsonc|css|scss|less|html?)$/i;
/** Languages VS Code checks out of the box: here "no errors reported" is meaningful. */
const BUILT_IN = /\.(m?[jt]sx?|c[jt]s|json|jsonc|css|scss|less)$/i;
export const isCheckedFile = (abs: string) => CHECKED.test(abs);

const key = (abs: string) => (process.platform === "win32" ? path.normalize(abs).toLowerCase() : path.normalize(abs));
const sig = (p: Problem) => `${p.severity}\u0000${p.code ?? ""}\u0000${p.message}`;
const errorsOf = (list: Problem[]) => list.filter((p) => p.severity === "error");

/** Problems in `after` that were not in `before` (same message and code; lines may have moved). */
export function newProblems(before: Problem[], after: Problem[]): Problem[] {
  const left = new Map<string, number>();
  for (const p of before) left.set(sig(p), (left.get(sig(p)) ?? 0) + 1);
  const out: Problem[] = [];
  for (const p of after) {
    const n = left.get(sig(p)) ?? 0;
    if (n > 0) left.set(sig(p), n - 1); else out.push(p);
  }
  return out;
}

function line(p: Problem, text: string | undefined, mark = ""): string {
  const code = p.code ? ` ${/^\d+$/.test(p.code) && (p.source || "").startsWith("ts") ? `TS${p.code}` : p.code}` : "";
  const src = text && text.trim() ? `\n      ${text.trim().slice(0, 140)}` : "";
  return `  line ${p.line}:${p.col} ${p.severity}${code}: ${p.message.replace(/\s+/g, " ").slice(0, 300)}${mark}${src}`;
}

const byPosition = (a: Problem, b: Problem) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) || a.line - b.line || a.col - b.col;

/**
 * The note added to an edit's result. `reported`: the language server answered after the edit
 * (otherwise "no errors" is only claimed for languages VS Code checks itself).
 */
export function formatEditProblems(rel: string, beforeOrUnknown: Problem[] | null, after: Problem[], reported: boolean, abs = "", text?: DiagnosticsApi["lineText"], others: { rel: string; added: Problem[]; abs: string }[] = []): string {
  const errs = errorsOf(after);
  const unknown = beforeOrUnknown === null;
  const before = beforeOrUnknown ?? [];
  const added = unknown ? [] : newProblems(before, after);
  const addedErrs = errorsOf(added);
  const addedWarns = added.filter((p) => p.severity === "warning");
  const parts: string[] = [];
  if (!errs.length) {
    const was = errorsOf(before).length;
    if (reported || BUILT_IN.test(rel)) parts.push(`[Editor check: ${reported ? "no errors" : "no errors reported yet (the language server may still be checking; the type check is the final word)"} in ${rel}${was ? ` (it had ${was} before this edit)` : ""}.${addedWarns.length ? ` New warning${addedWarns.length === 1 ? "" : "s"}: ${addedWarns.slice(0, 3).map((w) => `line ${w.line} ${w.message.replace(/\s+/g, " ").slice(0, 160)}`).join("; ")}` : ""}]`);
  } else {
    const newSet = new Set(addedErrs);
    const shown = [...errs].sort((a, b) => Number(newSet.has(b)) - Number(newSet.has(a)) || byPosition(a, b)).slice(0, 12);
    parts.push(`[Editor problems in ${rel} after this edit: ${errs.length} error${errs.length === 1 ? "" : "s"}${unknown ? " (the file was not checked before this edit, so some may be older: compare with your change)" : addedErrs.length ? `, ${addedErrs.length} NEW (caused by this edit or uncovered by it)` : ", none new (they were there before)"}:\n` +
      shown.map((p) => line(p, abs && text ? text(abs, p.line) : undefined, newSet.has(p) ? "  [new]" : "")).join("\n") +
      (errs.length > shown.length ? `\n  … ${errs.length - shown.length} more (get_problems with this path lists all)` : "") +
      (addedErrs.length || unknown ? "\nFix the new errors now, before other changes. If this edit made things worse, undo it (edit the text back) and rethink instead of stacking fixes.]" : "]"));
  }
  const worse = others.filter((o) => errorsOf(o.added).length);
  if (worse.length) {
    parts.push(`[Also new errors in other files after this change:\n${worse.slice(0, 5).map((o) => `${o.rel}:\n${errorsOf(o.added).slice(0, 3).map((p) => line(p, o.abs && text ? text(o.abs, p.line) : undefined)).join("\n")}`).join("\n")}${worse.length > 5 ? `\n… ${worse.length - 5} more files` : ""}]`);
  }
  return parts.join("\n");
}

/** A problem list for get_problems. */
export function formatProblemList(files: { rel: string; abs: string; problems: Problem[] }[], opts: { warnings: boolean; text?: DiagnosticsApi["lineText"]; max?: number }): { text: string; errors: number; warnings: number } {
  const max = opts.max ?? 80;
  let errors = 0, warnings = 0, shown = 0, hidden = 0;
  const blocks: string[] = [];
  const sorted = [...files].sort((a, b) => errorsOf(b.problems).length - errorsOf(a.problems).length || a.rel.localeCompare(b.rel));
  for (const f of sorted) {
    const list = f.problems.filter((p) => opts.warnings || p.severity === "error").sort(byPosition);
    errors += errorsOf(f.problems).length;
    warnings += f.problems.length - errorsOf(f.problems).length;
    if (!list.length) continue;
    const room = Math.max(0, max - shown);
    const take = list.slice(0, room);
    hidden += list.length - take.length;
    shown += take.length;
    if (take.length) blocks.push(`${f.rel} (${errorsOf(f.problems).length} error${errorsOf(f.problems).length === 1 ? "" : "s"}${opts.warnings ? `, ${f.problems.length - errorsOf(f.problems).length} warnings` : ""}):\n${take.map((p) => line(p, opts.text ? opts.text(f.abs, p.line) : undefined)).join("\n")}`);
  }
  const text = blocks.join("\n\n") + (hidden ? `\n\n… ${hidden} more not shown (narrow with path)` : "");
  return { text, errors, warnings };
}

export interface TrackerTiming { quietMs: number; noReportMs: number; maxMs: number; pollMs: number; firstReportMs: number }
const DEFAULT_TIMING: TrackerTiming = { quietMs: 1200, noReportMs: 3000, maxMs: 7000, pollMs: 120, firstReportMs: 1500 };

interface PendingEdit { abs: string; rel: string; at: number; msg: { content?: unknown } }

/**
 * One per request. Before an edit: remember the file's problems; after it: open the file for the
 * language server. When the round of tool calls is over, wait once until the server has answered
 * (or clearly has nothing to say), then add the note to each edited file's last result.
 */
export class EditProblemTracker {
  private sub: { dispose(): void } | null = null;
  private lastReport = new Map<string, number>();
  private before = new Map<string, Problem[] | null>();
  private othersBefore: Map<string, Problem[]> | null = null;
  private pending: PendingEdit[] = [];

  constructor(private api: DiagnosticsApi | null, private toRel: (abs: string) => string, private timing: TrackerTiming = DEFAULT_TIMING, private now: () => number = Date.now) {
    if (!api) return;
    try { this.sub = api.onChange((files) => { const t = this.now(); for (const f of files) this.lastReport.set(key(f), t); }); }
    catch { this.api = null; }
  }

  /**
   * Call just before an edit runs. A file the editor has not open yet is opened first and given
   * a moment for its first report, so "before" is real; otherwise it is marked unknown.
   */
  async beforeEdit(abs: string, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {
    if (!this.api || !isCheckedFile(abs) || this.before.has(key(abs))) return;
    const api = this.api;
    try {
      if (!this.othersBefore) this.othersBefore = new Map(api.all().map((f) => [key(f.abs), f.problems]));
      let known = api.isOpen ? api.isOpen(abs) : true;
      if (!known) {
        const start = this.now();
        // A file that does not exist yet (write_file creating it) had no problems.
        if (!(await api.open(abs).then(() => true, () => false))) { this.before.set(key(abs), []); return; }
        for (;;) {
          const last = this.lastReport.get(key(abs));
          if (last !== undefined && last >= start) { if (this.now() - last >= this.timing.pollMs * 3) { known = true; break; } }
          if (this.now() - start >= this.timing.firstReportMs) break;
          await sleep(this.timing.pollMs);
        }
      }
      const now = api.get(abs);
      this.before.set(key(abs), known || now.length ? now : null);
    } catch { /* the check is optional */ }
  }

  /** Call after an edit succeeded; `msg` is its tool result, which gets the note. */
  afterEdit(abs: string, msg: { content?: unknown }) {
    if (!this.api || !isCheckedFile(abs)) return;
    this.pending = this.pending.filter((p) => key(p.abs) !== key(abs));
    this.pending.push({ abs, rel: this.toRel(abs), at: this.now(), msg });
    this.api.open(abs).catch(() => undefined);
  }

  get hasPending() { return this.pending.length > 0; }

  private settled(p: PendingEdit, t: number): { done: boolean; reported: boolean } {
    const last = this.lastReport.get(key(p.abs));
    const reported = last !== undefined && last >= p.at;
    if (t - p.at >= this.timing.maxMs) return { done: true, reported };
    if (reported) return { done: t - last! >= this.timing.quietMs, reported };
    return { done: t - p.at >= this.timing.noReportMs, reported };
  }

  /** Wait for the language server, then add the notes. Returns how many notes were added. */
  async report(signal?: AbortSignal, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<number> {
    if (!this.api) return 0;
    if (!this.pending.length) { this.before.clear(); this.othersBefore = null; return 0; }
    const api = this.api;
    const pending = this.pending;
    this.pending = [];
    while (!signal?.aborted && !pending.every((p) => this.settled(p, this.now()).done)) await sleep(this.timing.pollMs);
    if (signal?.aborted) { this.before.clear(); this.othersBefore = null; return 0; }
    let notes = 0;
    try {
      const edited = new Set(pending.map((p) => key(p.abs)));
      const others: { rel: string; added: Problem[]; abs: string }[] = [];
      if (this.othersBefore) {
        for (const f of api.all()) {
          if (edited.has(key(f.abs)) || !isCheckedFile(f.abs)) continue;
          const added = newProblems(this.othersBefore.get(key(f.abs)) ?? [], f.problems);
          if (errorsOf(added).length) others.push({ rel: this.toRel(f.abs), added, abs: f.abs });
        }
      }
      pending.forEach((p, i) => {
        const b = this.before.get(key(p.abs));
        const note = formatEditProblems(p.rel, b === undefined ? null : b, api.get(p.abs), this.settled(p, this.now()).reported, p.abs, api.lineText?.bind(api), i === pending.length - 1 ? others : []);
        if (note && typeof p.msg.content === "string") { p.msg.content = `${p.msg.content}\n${note}`; notes++; }
      });
    } catch { /* the check is optional */ }
    this.before.clear();
    this.othersBefore = null;
    return notes;
  }

  dispose() { this.sub?.dispose(); this.sub = null; }
}

/** Open files and wait until the language server reported on them (for get_problems). */
export async function waitForReports(api: DiagnosticsApi, files: string[], timing: { quietMs: number; maxMs: number; noReportMs: number } = { quietMs: 900, maxMs: 9000, noReportMs: 2500 }, signal?: AbortSignal): Promise<Set<string>> {
  const last = new Map<string, number>();
  const sub = api.onChange((changed) => { const t = Date.now(); for (const f of changed) last.set(key(f), t); });
  const start = Date.now();
  try {
    for (const f of files) await api.open(f).catch(() => undefined);
    for (;;) {
      if (signal?.aborted) break;
      const t = Date.now();
      if (t - start >= timing.maxMs) break;
      const times = files.map((f) => last.get(key(f)));
      const anyQuiet = times.every((x) => x !== undefined ? t - x >= timing.quietMs : t - start >= timing.noReportMs);
      if (anyQuiet) break;
      await new Promise((r) => setTimeout(r, 120));
    }
  } finally { sub.dispose(); }
  return new Set(files.filter((f) => last.has(key(f))).map(key));
}
