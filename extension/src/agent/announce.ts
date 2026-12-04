import { AUTO_CONTINUE_PREFIX } from "../host/turns";

/**
 * Detects replies that only announce work ("I'll dig into the webview code…") without the tool
 * call that does it. A reply with no tool call ends the turn, so the user had to type "proceed".
 * Such replies get one automatic nudge to do the work now.
 *
 * Deliberately conservative: a question to the user, a long answer, a plan, or a reply that ends
 * in a conclusion is never treated as an announcement.
 */

const INTENT_START = /^(?:(?:ok(?:ay)?|alright|sure|great|got it|understood|now|next|first|then|so)[,.!]?\s+)*(?:I['’]ll|I will|I['’]m going to|I am going to|I['’]m about to|I am about to|I need to|I should|let me|let['’]s|let us)\b/i;
const INTENT_VERB = /\b(?:look|dig|read|check|inspect|examine|investigate|explore|search|scan|review|open|trace|find|figure|analy[sz]e|start|begin|go through|take a look|understand|research|map|draft|gather|verify)\b/i;

/** The last sentence (or line) of a reply, trimmed. */
function lastSentence(text: string): string {
  const lines = text.trim().split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || "";
  const sentences = last.split(/(?<=[.!?…])\s+/).filter(Boolean);
  return (sentences[sentences.length - 1] || last).replace(/^[-*>#\s]+/, "").replace(/\*\*/g, "");
}

export function looksLikeAnnouncement(text: string): boolean {
  const t = String(text || "").trim();
  if (!t || t.length > 700) return false;
  // Plans, code and tables are real answers.
  if (/```|^\s*\|.*\|\s*$|^\s*(?:\d+[.)]\s+.*\n\s*){3,}/m.test(t)) return false;
  const last = lastSentence(t);
  if (/\?\s*$/.test(last)) return false;
  // Sign-offs offer more help; they are not pending work.
  if (/^(?:let me know|feel free|if you(?:'d| would)? like|just let me know|happy to|I(?:'|’)ll be here|I can also)\b/i.test(last)) return false;
  if (/[:…]\s*$|\.\.\.\s*$/.test(t)) return INTENT_VERB.test(last) || INTENT_START.test(last);
  return INTENT_START.test(last) && INTENT_VERB.test(last);
}

export function autoContinueNote(readOnly: boolean): string {
  return `${AUTO_CONTINUE_PREFIX} Your last reply only announced what you will do, and a reply without a tool call ends the turn. Do it now in this response: call the tools you described (several at once when independent — read_file accepts a files list), then ${readOnly ? "give the answer or the draft plan" : "continue the task"}. Do not announce again.`;
}
