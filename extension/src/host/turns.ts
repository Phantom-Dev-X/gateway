import type { ChatMessage, TaskStatus, TurnUsage, TurnView, UiHistEntry, UsageTotals } from "../shared/protocol";
import { AUTO_CONTINUE_PREFIX, estimateTokens, summarizeTurns } from "../store/archiveStore";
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


/** A user message that starts a request (Kairo's automatic continue notes do not). */
export function isRequestStart(m: ChatMessage): boolean {
  return m.role === "user" && !(typeof m.content === "string" && m.content.startsWith(AUTO_CONTINUE_PREFIX));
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

/** Emergency size limit for the live requests: the setting, or 85% of the model's context window (48k tokens when unknown). */
export function archiveThreshold(setting: number, contextWindow?: number): number {
  if (setting > 0) return setting;
  return contextWindow && contextWindow > 0 ? Math.floor(contextWindow * 0.85) : 48_000;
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
