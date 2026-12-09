import type { Attachment, GatewayMode, ToWebview } from "../shared/protocol";
import type { GatewayModel } from "../shared/models";

/*
 * Several chats at once, like ChatGPT:
 *  - Opening, reading and starting chats is never blocked.
 *  - Only ONE chat may change files at a time (a Build request or a plan being carried out), so one
 *    chat cannot overwrite what another is fixing. Teach chats and plan drafting only read: any
 *    number of them run in parallel.
 *  - A message sent while it cannot start waits in a queue and starts by itself.
 *  - A chat that is not on screen keeps working. Its live events are kept (RunBuffer) and played
 *    back when it is opened, which draws and saves its transcript exactly as if it had been watched.
 */

/* ---------------- playback buffer ---------------- */

export interface RunBuffer {
  id: string;
  /** Transcript entries before this run (the playback continues from there). */
  from: number;
  events: ToWebview[];
  /** Continues events of an earlier run that were never shown (its `from` must not move). */
  inherited?: boolean;
}

/** Not part of the transcript: toasts, and token counts (kept by the host). */
const NOT_KEPT = new Set<ToWebview["type"]>(["toast", "usage", "chatUsage"]);
const MAX_TERMINAL_CHARS = 64_000;

/** Add one live event; streamed text pieces are merged so the buffer stays small. */
export function keepEvent(buf: RunBuffer, msg: ToWebview): void {
  if (NOT_KEPT.has(msg.type)) return;
  const last = buf.events[buf.events.length - 1];
  if (last && last.type === msg.type) {
    if ((msg.type === "assistantDelta" || msg.type === "thinkingDelta") && (last as typeof msg).type === msg.type) {
      (last as { text: string }).text += msg.text;
      return;
    }
    if (msg.type === "terminalOutput" && last.type === "terminalOutput" && last.callId === msg.callId) {
      last.chunk = (last.chunk + msg.chunk).slice(-MAX_TERMINAL_CHARS);
      return;
    }
  }
  buf.events.push({ ...msg } as ToWebview);
}

/* ---------------- the queue ---------------- */

export interface QueuedMessage {
  id: string;
  chatId: string;
  kind: "send" | "executePlan" | "resume";
  text: string;
  attachments: Attachment[];
  model: GatewayModel;
  mode: GatewayMode;
  stageModels?: GatewayModel[];
  createdAt: number;
}

/** Changes files: Build requests and carrying out a plan. */
export const changesFiles = (q: Pick<QueuedMessage, "kind" | "mode">): boolean => q.kind === "executePlan" || q.mode === "build";

/**
 * Which queued messages can start now, oldest first: the chat must be free, at most one message
 * per chat, and at most one that changes files (none while another chat changes files).
 */
export function startable(queue: QueuedMessage[], chatFree: (chatId: string) => boolean, writerBusy: boolean): QueuedMessage[] {
  const out: QueuedMessage[] = [];
  const usedChats = new Set<string>();
  let writer = writerBusy;
  for (const q of queue) {
    if (usedChats.has(q.chatId)) continue;
    usedChats.add(q.chatId); // later messages of the same chat wait for this one
    if (!chatFree(q.chatId)) continue;
    if (changesFiles(q)) {
      if (writer) continue;
      writer = true;
    }
    out.push(q);
  }
  return out;
}

/* ---------------- chat list ---------------- */

export function liveState(s: { running: boolean; needsYou: boolean; queued: number }): "running" | "needs" | "queued" | undefined {
  if (s.needsYou) return "needs";
  if (s.running) return "running";
  return s.queued ? "queued" : undefined;
}

/* ---------------- what other chats changed ---------------- */

export interface ChangeLite { path: string; ts: number; source: string; chatId?: string }

export interface OtherChange { path: string; who: string[]; count: number }

/** Files changed after `since` by anyone but this chat (other chats, you, outside tools), grouped by file. */
export function changesByOthers(records: ChangeLite[], chatId: string, since: number, titleOf: (id: string) => string | undefined, opts: { paths?: Set<string>; onlyChats?: boolean } = {}): OtherChange[] {
  const byPath = new Map<string, { who: Set<string>; count: number; ts: number }>();
  for (const r of records) {
    if (r.ts <= since) continue;
    if (opts.paths && !opts.paths.has(r.path)) continue;
    const fromChat = (r.source === "ai" || r.source === "restore") && !!r.chatId;
    if (fromChat && r.chatId === chatId) continue;
    if (opts.onlyChats && !fromChat) continue;
    const who = fromChat ? `chat “${titleOf(r.chatId!) || "another chat"}”` : r.source === "human" ? "you" : r.source === "external" ? "a tool outside Kairo" : r.source === "restore" ? "an undo" : "another chat";
    const e = byPath.get(r.path) || { who: new Set<string>(), count: 0, ts: 0 };
    e.who.add(who); e.count++; e.ts = Math.max(e.ts, r.ts);
    byPath.set(r.path, e);
  }
  return [...byPath].sort((a, b) => b[1].ts - a[1].ts).map(([path, e]) => ({ path, who: [...e.who], count: e.count }));
}

const MAX_LISTED = 15;
const listChanges = (list: OtherChange[], mark?: Set<string>) =>
  list.slice(0, MAX_LISTED).map((c) => `- ${c.path} — by ${c.who.join(" and ")}${c.count > 1 ? ` (${c.count} changes)` : ""}${mark?.has(c.path) ? " ← this chat changed it before" : ""}`).join("\n") +
  (list.length > MAX_LISTED ? `\n- and ${list.length - MAX_LISTED} more files` : "");

/** System-prompt note for a chat that continues after other chats changed files. */
export function otherChatsNote(list: OtherChange[], mine: Set<string>): string {
  if (!list.length) return "";
  return `# Changed by other Kairo chats since this chat's last request\n${listChanges(list, mine)}\n` +
    "These files may not look like you remember. Read a file again before editing it, build on those changes, and do not undo them unless the user asks. If they clash with what this chat was doing, tell the user what the other chat changed.";
}

/** System-prompt note while another chat is changing files (for Plan and Teach chats running beside it). */
export function busyWriterNote(w: { title: string; task: string; changed: string[]; planned: string[] }, mode: GatewayMode): string {
  const files = [...new Set([...w.changed, ...w.planned])];
  const lines = [`# Another chat is changing files right now`, `Chat “${w.title}” is working on: ${w.task.replace(/\s+/g, " ").slice(0, 200) || "a Build request"}.`];
  if (w.changed.length) lines.push(`Files it changed so far: ${w.changed.slice(0, 20).join(", ")}${w.changed.length > 20 ? ` and ${w.changed.length - 20} more` : ""}.`);
  if (w.planned.length) lines.push(`Files its plan will change: ${w.planned.slice(0, 20).join(", ")}${w.planned.length > 20 ? " …" : ""}.`);
  if (mode === "plan") lines.push(files.length
    ? "Avoid planning edits to these files. If the plan really must touch one of them, say so plainly in the plan: it will be checked against that chat's changes before it runs."
    : "Avoid planning edits to files that chat is likely to change.");
  else if (mode === "teach") lines.push("These files may change while you explain them; if what you read looks half-finished, say that the other chat is still working on it.");
  else lines.push("Only one chat changes files at a time, so this request runs after it.");
  return lines.join("\n");
}

/** The question shown before carrying out a plan whose files changed after it was worked out. */
export function planConflictText(list: OtherChange[]): string {
  return `These files from the plan were changed after the plan was worked out:\n${listChanges(list)}\n\n` +
    "“Rethink” makes Kairo read them again and update the plan before anything is changed. “Run anyway” carries out the plan as it is.";
}

/** The message Rethink sends (as a Plan-mode request in the same chat). */
export function rethinkMessage(list: OtherChange[]): string {
  return `Rethink the plan before it runs. These files changed after it was worked out:\n${listChanges(list)}\n` +
    "Read them again, keep those changes (do not undo them), update the plan to fit the current code, and offer it for finalizing again.";
}

/** Files a staged plan will change. */
export function planFiles(planJson: string | null | undefined): string[] {
  if (!planJson) return [];
  try {
    const plan = JSON.parse(planJson);
    return [...new Set<string>((plan?.stages || []).flatMap((s: any) => (Array.isArray(s?.files) ? s.files : [])).map((f: unknown) => String(f).replace(/\\/g, "/").replace(/^\.\//, "")))];
  } catch { return []; }
}
