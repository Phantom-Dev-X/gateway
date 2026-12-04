import type { ChatMessage, TurnView, UiHistEntry } from "../shared/protocol";
import { estimateTokens, summarizeTurns } from "../store/archiveStore";

/**
 * One request in a chat and the points it can be rewound to. Message positions are absolute
 * (archived messages included), so they stay valid after the oldest turns are archived.
 */
export interface TurnInfo {
  id: string;
  /** 1-based request number in the chat. */
  n: number;
  text: string;
  kind: "send" | "plan";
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
}

export interface ChatUsage { prompt: number; completion: number; total: number; requests: number; estimated: number }
export const emptyUsage = (): ChatUsage => ({ prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 });

export type RewindPoint = "before" | "after";

/** Where the transcript is cut: before the request's own message, or after its turn-end marker. */
export function cutEntries(entries: UiHistEntry[], turnId: string, point: RewindPoint): UiHistEntry[] | null {
  if (point === "before") {
    const i = entries.findIndex((e) => e.kind === "user" && e.turnId === turnId);
    return i < 0 ? null : entries.slice(0, i);
  }
  let i = -1;
  entries.forEach((e, k) => { if (e.kind === "turnEnd" && e.turnId === turnId) i = k; });
  if (i < 0) {
    // No end marker (stopped request): cut before the next request.
    const start = entries.findIndex((e) => e.kind === "user" && e.turnId === turnId);
    if (start < 0) return null;
    const next = entries.findIndex((e, k) => k > start && e.kind === "user");
    return next < 0 ? entries.slice() : entries.slice(0, next);
  }
  return entries.slice(0, i + 1);
}

/** The rewind target in messages, or null when the request never finished (only "before" works). */
export function rewindLength(turn: TurnInfo, point: RewindPoint): number | null {
  return point === "before" ? turn.histStart : turn.histEnd ?? null;
}

/**
 * How many leading messages to archive so the conversation fits again. Cuts only at the start of
 * a request (a user message) so tool exchanges stay whole, and always keeps the last `keepTurns`.
 */
export function chooseArchiveCut(messages: ChatMessage[], thresholdTokens: number, keepTurns = 3): number {
  if (estimateTokens(messages) <= thresholdTokens) return 0;
  const starts = messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i > 0);
  const candidates = starts.slice(0, Math.max(0, starts.length - keepTurns + 1));
  if (!candidates.length) return 0;
  const target = thresholdTokens * 0.6;
  for (const cut of candidates) if (estimateTokens(messages.slice(cut)) <= target) return cut;
  return candidates.at(-1)!;
}

/** Automatic threshold: half the model's context window, 48k tokens when unknown. */
export function archiveThreshold(setting: number, contextWindow?: number): number {
  if (setting > 0) return setting;
  return contextWindow && contextWindow > 8000 ? Math.floor(contextWindow * 0.5) : 48000;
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
  return turns.map((t) => ({ id: t.id, n: t.n, files: t.files || 0, canBefore: restorable(t.cpBefore), canAfter: restorable(t.cpAfter), finished: t.histEnd !== undefined }));
}
