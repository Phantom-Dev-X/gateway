import type { ChatMessage, TaskStatus, TurnUsage, TurnView, UiHistEntry, UsageTotals } from "../shared/protocol";
import { AUTO_CONTINUE_PREFIX, estimateTokens, isKairoNote, summarizeTurns } from "../store/archiveStore";
export { AUTO_CONTINUE_PREFIX };

/**
 * One request in a chat and the points it can be rewound to. Message positions are absolute
 * (archived messages included), so they stay valid after the oldest turns are archived.
 */
export interface TurnInfo {
  id: string;
  /** 1-based request number in the chat. */
  n: number;
  text: string;
  kind: "send" | "plan" | "resume";
  ts: number;
  endTs?: number;
  /** Change-history checkpoints before / after the request. */
  cpBefore?: string;
  cpAfter?: string;
  /** Conversation length before the request's message / after its last reply. */
  histStart: number;
  histEnd?: number;
  /** Files changed by the request. */
  files?: number;
  failed?: boolean;
  /** Stopped by the user, or cut off by a VS Code reload (both can be resumed). */
  stopped?: boolean;
  interrupted?: boolean;
  usage?: TurnUsage;
}

export type ChatUsage = UsageTotals;
export const emptyUsage = (): ChatUsage => ({ prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 });

export type RewindPoint = "before" | "after";

/** Where the transcript is cut: before the request's own message, or after its turn-end marker. */
export function cutEntries(entries: UiHistEntry[], turnId: string, point: RewindPoint): UiHistEntry[] | null {
  const starts = (e: UiHistEntry) => e.kind === "user" || e.kind === "resume";
  if (point === "before") {
    const i = entries.findIndex((e) => starts(e) && (e as { turnId?: string }).turnId === turnId);
    return i < 0 ? null : entries.slice(0, i);
  }
  let i = -1;
  entries.forEach((e, k) => { if (e.kind === "turnEnd" && e.turnId === turnId) i = k; });
  if (i < 0) {
    // No end marker (stopped request): cut before the next request.
    const start = entries.findIndex((e) => starts(e) && (e as { turnId?: string }).turnId === turnId);
    if (start < 0) return null;
    const next = entries.findIndex((e, k) => k > start && starts(e));
    return next < 0 ? entries.slice() : entries.slice(0, next);
  }
  return entries.slice(0, i + 1);
}

/** The rewind target in messages, or null when the request never finished (only "before" works). */
export function rewindLength(turn: TurnInfo, point: RewindPoint): number | null {
  return point === "before" ? turn.histStart : turn.histEnd ?? null;
}


/**
 * A user message that starts a request. A request is the user's message plus everything up to their
 * next one: replies, notes, tool calls and results, questions, and Kairo's own notes (auto-continue,
 * Continue/handover, cut-off continuations, self-check), which never start a request.
 */
export function isRequestStart(m: ChatMessage): boolean {
  return m.role === "user" && !isKairoNote(m);
}

/** [start, end) message ranges of each request (messages before the first request join it). */
export function requestRanges(messages: ChatMessage[]): [number, number][] {
  const starts = messages.map((m, i) => (isRequestStart(m) ? i : -1)).filter((i) => i >= 0);
  if (!messages.length) return [];
  if (!starts.length || starts[0] !== 0) starts.unshift(0);
  return starts.map((s, k) => [s, k + 1 < starts.length ? starts[k + 1] : messages.length] as [number, number]);
}

/**
 * How many leading messages to archive. The conversation keeps the last `keepRequests` requests
 * live; everything older is archived (still searchable through recall_history). Only when even
 * those requests exceed `limitTokens` are more of them archived, always keeping the newest one.
 * Cuts happen only at the start of a request (a user message), so tool exchanges stay whole.
 */
export function chooseArchiveCut(messages: ChatMessage[], keepRequests: number, limitTokens = Infinity): number {
  const starts = messages.map((m, i) => (isRequestStart(m) ? i : -1)).filter((i) => i >= 0);
  const keep = Math.max(1, Math.floor(keepRequests) || 1);
  let cut = starts.length > keep ? starts[starts.length - keep] : 0;
  if (estimateTokens(messages.slice(cut)) > limitTokens) {
    for (const s of starts) {
      if (s <= cut) continue;
      cut = s;
      if (estimateTokens(messages.slice(cut)) <= limitTokens * 0.8) break;
    }
  }
  return cut;
}

/** Size limit for the live requests: the setting, or 70% of the model's context window (48k tokens when unknown). 70% leaves room for the tools, the instructions and a full reply (0.16.30: was 85%, which left too little). */
export function archiveThreshold(setting: number, contextWindow?: number): number {
  if (setting > 0) return setting;
  return contextWindow && contextWindow > 0 ? Math.floor(contextWindow * 0.7) : 48_000;
}

/** Short summary carried into the next chat when a task is marked complete. */
export function buildCarryover(title: string, messages: ChatMessage[], archivedSummaries: string[], changedFiles: string[], chatId: string): string {
  const { summary } = summarizeTurns(messages);
  const lines = [`Previous task: “${title}” (chat ${chatId}). The user marked it complete.`];
  if (archivedSummaries.length) lines.push(`Earlier parts: ${archivedSummaries.slice(-3).join(" | ").slice(0, 900)}`);
  lines.push(summary.slice(0, 1400));
  if (changedFiles.length) lines.push(`Files changed in that task: ${changedFiles.slice(0, 25).join(", ")}${changedFiles.length > 25 ? ` (+${changedFiles.length - 25} more)` : ""}`);
  lines.push("Use recall_history (query or id) for details from that chat, and list_changes / get_diff for its file changes.");
  return lines.join("\n");
}

export function turnViews(turns: TurnInfo[], restorable: (cp?: string) => boolean): TurnView[] {
  return turns.map((t) => ({ id: t.id, n: t.n, files: t.files || 0, canBefore: restorable(t.cpBefore), canAfter: restorable(t.cpAfter), finished: t.histEnd !== undefined, text: t.text.replace(/\s+/g, " ").slice(0, 120), ...(t.usage ? { usage: t.usage } : {}) }));
}

/**
 * Task state for Task history. `live` describes the open chat: running (the agent is working) or
 * waiting (a plan needs your decision, or a stage is paused).
 */
export function taskStatus(chat: { turns?: TurnInfo[]; completedAt?: number }, live?: { running?: boolean; waiting?: boolean }): TaskStatus {
  if (live?.running) return "running";
  if (live?.waiting) return "pending";
  const last = chat.turns?.at(-1);
  if (chat.completedAt && (!last || last.ts <= chat.completedAt)) return "completed";
  if (!last) return chat.completedAt ? "completed" : "open";
  if (last.interrupted || last.stopped) return "pending";
  if (last.failed) return "failed";
  return "open";
}

/**
 * Requests that never finished because VS Code closed mid-request. They are marked interrupted;
 * returns them so the caller can add a "Continue" note to the transcript.
 */
export function markInterrupted(turns: TurnInfo[] | undefined, busyTurnId?: string): TurnInfo[] {
  const out: TurnInfo[] = [];
  for (const t of turns || []) {
    if (t.endTs !== undefined || t.id === busyTurnId) continue;
    t.endTs = t.ts;
    t.interrupted = true;
    t.failed = true;
    out.push(t);
  }
  return out;
}


/** Requests shown as detailed summaries (the newest archived ones); older ones get one line each. */
export const DETAILED_SUMMARIES = 4;
const SHORT_LIST_MAX = 40;

/** The "Earlier in this chat" prompt section: older requests short, the newest archived ones in detail. */
export function earlierInChat(segs: { id: string; fromTurn: number; toTurn: number; summary: string; detail?: string; short?: string }[]): string {
  const range = (s: { fromTurn: number; toTurn: number }) => (s.fromTurn === s.toTurn ? `request ${s.fromTurn}` : `requests ${s.fromTurn}–${s.toTurn}`);
  const detailed = segs.slice(-DETAILED_SUMMARIES);
  const older = segs.slice(0, -DETAILED_SUMMARIES);
  const lines = [
    "# Earlier in this chat",
    `The conversation above holds only the latest requests word for word. The ${segs.length} older request${segs.length === 1 ? " is" : "s are"} summarized here, oldest first. Any of them can be read word for word: call recall_history with its id (long ones come in parts), or with a query to search. When the user refers to something earlier, or a summary lacks a detail you need (exact code, an error message, a decision), read it first. Do not guess.`,
  ];
  if (older.length) {
    const shown = older.slice(-SHORT_LIST_MAX);
    lines.push("## Older requests (short)");
    if (older.length > shown.length) lines.push(`(${older.length - shown.length} earlier archived parts are not listed: find them with recall_history and a query.)`);
    for (const s of shown) lines.push(`- ${s.id} · ${range(s)}: ${(s.short || s.summary).replace(/\s+/g, " ").slice(0, 260)}`);
  }
  lines.push("## Most recent archived requests (detailed)");
  for (const s of detailed) lines.push(`### ${s.id} · ${range(s)}\n${(s.detail || s.summary).trim().slice(0, 2600)}`);
  return lines.join("\n");
}
