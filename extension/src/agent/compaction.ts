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

/**
 * The id a hidden result is addressed by: its tool_call_id, plus "#n" (its n-th use in the whole
 * conversation) when a provider reuses that id. Both hiding passes and read_output use this one map,
 * so an id always names exactly the result the note was written for.
 */
function resultIds(messages: ChatMessage[]): Map<number, string> {
  const uses = new Map<string, number>();
  const seen = new Map<string, number>();
  const out = new Map<number, string>();
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== "tool") continue;
    const id = (messages[i] as any).tool_call_id as string | undefined;
    if (id) uses.set(id, (uses.get(id) || 0) + 1);
  }
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== "tool") continue;
    const id = (messages[i] as any).tool_call_id as string | undefined;
    if (!id) continue;
    const n = (seen.get(id) || 0) + 1;
    seen.set(id, n);
    out.set(i, (uses.get(id) || 0) > 1 ? `${id}#${n}` : id);
  }
  return out;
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
  // Some providers reuse call ids (call_0, call_1 …); a repeated id gets "#n" (its n-th use in the
  // conversation) so read_output finds exactly this result.
  const numbered = resultIds(messages);
  let changed = false;
  const out = messages.map((m, i) => {
    const rawId = m.role === "tool" && i > start ? (m as any).tool_call_id as string | undefined : undefined;
    if (older.has(i)) {
      const text = typeof m.content === "string" ? m.content : "";
      const call = rawId ? calls.get(rawId) : undefined;
      const id = numbered.get(i);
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

/**
 * The full text behind a hidden result or notes id. "id#n" is the n-th result with that id in the
 * request in progress; a plain id is the newest message with it.
 */
export function findHiddenText(messages: ChatMessage[], id: string): string | null {
  const numbered = /^(.+)#(\d+)$/.exec(id);
  if (numbered && !id.startsWith(NOTES_ID_PREFIX)) {
    let n = 0;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i] as any;
      if (m.role === "tool" && m.tool_call_id === numbered[1] && ++n === Number(numbered[2])) return typeof m.content === "string" ? m.content : null;
    }
    return null;
  }
  const notes = id.startsWith(NOTES_ID_PREFIX) ? id.slice(NOTES_ID_PREFIX.length) : null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as any;
    if (notes) { if (m.role === "assistant" && m.tool_calls?.[0]?.id === notes && typeof m.content === "string") return m.content; }
    else if (m.role === "tool" && m.tool_call_id === id && typeof m.content === "string") return m.content;
  }
  return null;
}

/** Results kept word for word when the conversation is close to filling the model's window. */
export const KEEP_RECENT_WHEN_TIGHT = 4;

/**
 * Makes room in the middle of a request (the host only archives between requests). When what is
 * about to be sent is over `limitTokens`, or `force` is set (the last reply ran out of room):
 *  1. only the latest KEEP_RECENT_WHEN_TIGHT results of the request in progress stay word for word;
 *  2. if that is still too much, long tool results and long working notes of the EARLIER requests
 *     become one-line notes too (read_output with the id brings each back word for word).
 * The user's messages and Kairo's final answers are never touched. Only what is sent changes.
 */
export function makeRoom(messages: ChatMessage[], limitTokens: number, force = false, tokens: (m: ChatMessage[]) => number): { messages: ChatMessage[]; squeezed: boolean } {
  if (!force && tokens(messages) <= limitTokens) return { messages, squeezed: false };
  let out = compactOlderResults(messages, KEEP_RECENT_WHEN_TIGHT);
  if (tokens(out) <= limitTokens && !force) return { messages: out, squeezed: out !== messages };
  const start = currentRequestStart(out);
  const calls = new Map<string, { name: string; args: string }>();
  for (let i = 0; i < start; i++) {
    for (const tc of (out[i] as any).tool_calls || []) calls.set(tc.id, { name: tc.function?.name || "tool", args: tc.function?.arguments || "" });
  }
  // An earlier request can reuse the ids of the current one (call_0, call_1 …): address those
  // results the same numbered way, or read_output would resolve the id to a different, newer result.
  const numbered = resultIds(out);
  let changed = false;
  const squeezed = out.map((m, i) => {
    if (i >= start) return m;
    const text = typeof m.content === "string" ? m.content : "";
    if (m.role === "tool" && text.length >= MIN_HIDE_CHARS && !text.startsWith("[Hidden to save room")) {
      const rawId = (m as any).tool_call_id as string | undefined;
      const call = rawId ? calls.get(rawId) : undefined;
      if (!rawId || (call && NEVER_HIDE.has(call.name))) return m;
      const id = numbered.get(i) || rawId;
      const target = call ? actionTarget(call.args) : "";
      changed = true;
      return { ...m, content: `[Hidden to save room: a ${call?.name || "tool"} result from an earlier request${target ? ` (${target})` : ""}, ${text.length} characters. Call read_output with id "${id}" to see it again word for word. Run the tool again only if the content may have changed since.]` };
    }
    if (m.role === "assistant" && (m as any).tool_calls?.length && text.length > NOTES_HIDE_OVER) {
      const id = `${NOTES_ID_PREFIX}${(m as any).tool_calls[0].id}`;
      changed = true;
      return { ...m, content: `${text.slice(0, NOTES_KEEP_CHARS)}… [The rest of these notes (${text.length - NOTES_KEEP_CHARS} more characters) is hidden to save room; read_output with id "${id}" shows them in full.]` };
    }
    return m;
  });
  if (changed) out = squeezed;
  return { messages: out, squeezed: out !== messages };
}
