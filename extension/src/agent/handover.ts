/**
 * Handover after a stopped or failed attempt. Kairo's working notes are the model's own reasoning;
 * providers don't send that back on the next call, so a model that continues (often a different
 * one after failover) loses why the last attempt did what it did. The handover gives it the most
 * recent notes, a short list of what was actually done, and the error that stopped it, and tells
 * it to treat the notes as unverified.
 */
import type { UiHistEntry } from "../shared/protocol";

export interface HandoverInput {
  /** Working notes of the stopped attempt, oldest first. */
  notes: string;
  /** What the attempt did, oldest first ("read_file src/a.ts: done"). */
  actions: string[];
  /** Why it stopped, if known. */
  error?: string;
}

/** Most recent notes kept (about 1,000 tokens), and the most recent actions. */
export const HANDOVER_NOTES_CHARS = 4000;
export const HANDOVER_MAX_ACTIONS = 30;

const oneLine = (s: unknown, max: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

/** The part of a tool's arguments that says what it worked on (path, query, command…). */
export function actionTarget(args: string): string {
  try {
    const a = JSON.parse(args || "{}");
    const v = a.path ?? a.command ?? a.query ?? a.name ?? a.url ?? a.dir ?? (Array.isArray(a.files) ? a.files.map((f: any) => f?.path ?? f).join(", ") : "");
    return oneLine(v, 120);
  } catch { return ""; }
}

/** Keep the end of the notes, cut at a line start so the first kept line is whole. */
function tailNotes(notes: string): string {
  const t = String(notes || "").trim();
  if (t.length <= HANDOVER_NOTES_CHARS) return t;
  let cut = t.slice(-HANDOVER_NOTES_CHARS);
  const nl = cut.indexOf("\n");
  if (nl > 0 && nl < 400) cut = cut.slice(nl + 1);
  return "[…earlier notes omitted]\n" + cut;
}

/**
 * The handover text, or "" when there is nothing to hand over. `stage` adds the note that the
 * failed attempt's file changes were rolled back.
 */
export function buildHandover(input: HandoverInput, opts: { stage?: boolean } = {}): string {
  const notes = tailNotes(input.notes);
  const actions = input.actions.filter(Boolean);
  const error = oneLine(input.error, 400);
  if (!notes && !actions.length && !error) return "";
  const shown = actions.slice(-HANDOVER_MAX_ACTIONS);
  const lines = [
    `[Kairo handover] The previous attempt ${opts.stage ? "at this stage" : "at this request"} stopped${error ? ` with: ${error}` : ""}.` +
      ` Below are its working notes (its own unverified thinking) and what it actually did.` +
      (opts.stage ? " Its file changes were rolled back, so the files are as they were before the stage; apply the operations again." : " Its tool results are already in the conversation above; files it edited are already changed."),
    "Treat the notes as a colleague's scratch notes, not facts: they can contain wrong guesses, misread code or a plan that was already failing. Check any claim against the real files or tool results before relying on it. If something in the notes looks wrong, say so in one line and correct course. Learn from the error so you don't repeat it, and don't redo work that already succeeded.",
  ];
  if (notes) lines.push("<previous_working_notes>\n" + notes + "\n</previous_working_notes>");
  if (shown.length) lines.push("<previous_actions>\n" + (actions.length > shown.length ? `- (${actions.length - shown.length} earlier actions omitted)\n` : "") + shown.map((a) => `- ${a}`).join("\n") + "\n</previous_actions>");
  return lines.join("\n\n");
}

/**
 * Handover input from the saved chat entries of the last request (works after a VS Code reload
 * too): every entry after the last user message or Continue.
 */
export function handoverFromEntries(entries: UiHistEntry[]): HandoverInput {
  let start = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const k = entries[i].kind;
    if (k === "user" || k === "resume") { start = i + 1; break; }
  }
  const notes: string[] = []; const actions: string[] = []; let error = "";
  for (const e of entries.slice(start)) {
    if (e.kind === "thinking" && e.text?.trim()) notes.push(e.text.trim());
    else if (e.kind === "tool") {
      const target = actionTarget(e.args);
      actions.push(`${e.name}${target ? ` ${target}` : ""}: ${e.ok ? "done" : `failed (${oneLine(e.summary, 160)})`}`);
    } else if (e.kind === "terminal") {
      const how = e.status === "rejected" ? (e.feedback ? `not run, the user said: ${oneLine(e.feedback, 160)}` : "rejected by the user")
        : e.exitCode != null ? `exit ${e.exitCode}` : e.status;
      actions.push(`run_command \`${oneLine(e.command, 140)}\`: ${how}`);
    } else if (e.kind === "error") error = e.text;
  }
  return { notes: notes.join("\n\n"), actions, error };
}
