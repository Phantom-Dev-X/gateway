import type { ChatMessage } from "../shared/protocol";
import { isKairoNote } from "../store/archiveStore";
import { actionTarget } from "./handover";

/**
 * Inside a long request every model call re-sends every earlier tool result. Only the latest
 * KEEP_RECENT_RESULTS results of the request in progress are sent word for word; each older one
 * is replaced by a one-line note with its id, and read_output brings it back word for word. Long
 * working notes from those older steps keep their beginning, with the rest available the same way.
 * Earlier requests are not touched here, and the stored conversation never changes: this only
 * shapes what is sent.
 */

export const KEEP_RECENT_RESULTS = 10;
/** Results shorter than this are kept: a note would save almost nothing. */
const MIN_HIDE_CHARS = 800;
/** Working notes longer than this (in the older steps) keep only their beginning. */
const NOTES_HIDE_OVER = 1500;
const NOTES_KEEP_CHARS = 600;
/** Results that carry the user's decisions or answers are always sent in full. */
const NEVER_HIDE = new Set(["ask_question", "propose_plan", "offer_plan_finalization", "load_tools"]);
export const NOTES_ID_PREFIX = "notes:";

/** Index of the user message that started the request in progress (Kairo's own notes don't). */
export function currentRequestStart(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && !isKairoNote(m)) return i;
  }
  return 0;
}

export function compactOlderResults(messages: ChatMessage[], keep = KEEP_RECENT_RESULTS): ChatMessage[] {
  const start = currentRequestStart(messages);
  const toolIdx: number[] = [];
  for (let i = start + 1; i < messages.length; i++) if (messages[i].role === "tool") toolIdx.push(i);
  if (toolIdx.length <= keep) return messages;
  const older = new Set(toolIdx.slice(0, toolIdx.length - keep));
  const firstKept = toolIdx[toolIdx.length - keep];
  // The assistant message that asked for the first kept result: notes before it are "older steps".
  let callerOfFirstKept = firstKept;
  while (callerOfFirstKept > start && messages[callerOfFirstKept].role !== "assistant") callerOfFirstKept--;
  const calls = new Map<string, { name: string; args: string }>();
  for (let i = start + 1; i < messages.length; i++) {
    for (const tc of (messages[i] as any).tool_calls || []) calls.set(tc.id, { name: tc.function?.name || "tool", args: tc.function?.arguments || "" });
  }
  let changed = false;
  const out = messages.map((m, i) => {
    if (older.has(i)) {
      const text = typeof m.content === "string" ? m.content : "";
      const id = (m as any).tool_call_id as string | undefined;
      const call = id ? calls.get(id) : undefined;
      if (!id || text.length < MIN_HIDE_CHARS || (call && NEVER_HIDE.has(call.name))) return m;
      const target = call ? actionTarget(call.args) : "";
      changed = true;
      return {
        ...m,
        content: `[Hidden to save room: an earlier ${call?.name || "tool"} result${target ? ` (${target})` : ""}, ${text.length} characters. Call read_output with id "${id}" to see it again word for word (add lines, find or block for just a part). Run the tool again only if the content may have changed since.]`,
      };
    }
    if (i > start && i < callerOfFirstKept && m.role === "assistant" && (m as any).tool_calls?.length && typeof m.content === "string" && m.content.length > NOTES_HIDE_OVER) {
      const id = `${NOTES_ID_PREFIX}${(m as any).tool_calls[0].id}`;
      changed = true;
      return { ...m, content: `${m.content.slice(0, NOTES_KEEP_CHARS)}… [The rest of these notes (${m.content.length - NOTES_KEEP_CHARS} more characters) is hidden to save room; read_output with id "${id}" shows them in full.]` };
    }
    return m;
  });
  return changed ? out : messages;
}

/** The full text behind a hidden result or notes id, searching the newest messages first. */
export function findHiddenText(messages: ChatMessage[], id: string): string | null {
  const notes = id.startsWith(NOTES_ID_PREFIX) ? id.slice(NOTES_ID_PREFIX.length) : null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as any;
    if (notes) { if (m.role === "assistant" && m.tool_calls?.[0]?.id === notes && typeof m.content === "string") return m.content; }
    else if (m.role === "tool" && m.tool_call_id === id && typeof m.content === "string") return m.content;
  }
  return null;
}
