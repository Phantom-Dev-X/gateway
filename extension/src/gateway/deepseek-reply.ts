/**
 * DeepSeek reply parsing — the JSON action contract, plus the native DSML markup
 * DeepSeek sometimes leaks instead of the agreed JSON.
 *
 * Kept in its own module (split out of the removed multi-account worker runner) so the
 * provider and any future orchestration can share one validator. Validation itself is
 * delegated to the shared Meta action parser.
 */
import { parseMetaActionResponse } from "./meta";

/** A reply that is simply words is a final answer. */
function plainAnswer(text: string, tools: any[]): ReturnType<typeof parseMetaActionResponse> {
  const answer = String(text || "").trim();
  if (!answer) throw new Error("The model returned an empty response.");
  const hasActions = tools.length > 0;
  // Nothing to run: answer, and let the caller show it as the reply.
  return hasActions ? { content: answer, toolCalls: [], finishReason: "stop" } : { content: answer, toolCalls: [], finishReason: "stop" };
}

/**
 * The cooperative shape: a normal answer plus one fenced ```kairo block (or ```json / ```tool)
 * carrying the action envelope. Returns the payload with the block removed from the visible text.
 */
export function extractKairoBlock(text: string): { payload: any; prose: string } | null {
  const re = /```(?:kairo|json|tool|kairo-tool)[ \t]*\r?\n([\s\S]*?)```/gi;
  const found: { raw: string; body: string; index: number; length: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) found.push({ raw: m[0], body: m[1], index: m.index, length: m[0].length });
  // Last block first: the contract asks for the machine block at the end.
  for (const f of [...found].reverse()) {
    let obj: any;
    try { obj = JSON.parse(f.body.trim()); } catch { continue; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    if (!("status" in obj) && !("actions" in obj)) continue;
    const prose = (text.slice(0, f.index) + text.slice(f.index + f.length)).replace(/\n{3,}/g, "\n\n").trim();
    const payload: any = { ...obj };
    if (!payload.status) payload.status = Array.isArray(payload.actions) && payload.actions.length ? "needs_results" : "complete";
    // Prose rides along only when the block asks for work: a final answer must stay one answer.
    if (payload.status === "needs_results" && prose) {
      payload.message = typeof payload.message === "string" && payload.message.trim()
        ? `${prose.slice(0, 3600)}\n\n${payload.message}`.slice(0, 4000)
        : prose.slice(0, 4000);
    } else if (payload.status === "complete" && typeof payload.answer !== "string") {
      payload.answer = prose.slice(0, 8000);
    }
    return { payload, prose };
  }
  return null;
}

function decodeCodeFence(s: string): string {
  const m = /^```(\w*)\r?\n([\s\S]*?)\r?\n?```$/.exec(String(s).trim());
  return m ? m[2] : s;
}

/**
 * Parse one DeepSeek action reply: the Kairo JSON contract, or the native DSML
 * tool-call markup DeepSeek sometimes leaks (translated into the same shape).
 * Throws with plain-worded errors; validation is the shared Meta action parser.
 */
export function parseDeepSeekActionReply(raw: string, tools: any[], opts: { allowProse?: boolean } = {}): ReturnType<typeof parseMetaActionResponse> {
  const replyText = String(raw ?? "").trim();
  if (!replyText) throw new Error("DeepSeek returned an empty response.");
  // DeepSeek sometimes leaks its native DSML tool-call markup instead of the JSON
  // contract. Translate it into the same action shape and validate it all the same.
  if (/<\s*[｜|]*\s*DSML/i.test(replyText)) {
    const invokeRe = /<\s*[｜|]*\s*DSML\s*[｜|]*\s*invoke\b([^>]*)>([\s\S]*?)<\s*\/\s*[｜|]*\s*DSML\s*[｜|]*\s*invoke\s*>/gi;
    const actions: { action: string; arguments: any }[] = [];
    let im: RegExpExecArray | null;
    while ((im = invokeRe.exec(replyText))) {
      const name = (/\bname="([^"]+)"/.exec(im[1]) || [])[1] || "";
      const args: any = {};
      const paramRe = /<\s*[｜|]*\s*DSML\s*[｜|]*\s*parameter\b([^>]*)>([\s\S]*?)<\s*\/\s*[｜|]*\s*DSML\s*[｜|]*\s*parameter\s*>/gi;
      let pm: RegExpExecArray | null;
      while ((pm = paramRe.exec(im[2]))) {
        const pname = (/\bname="([^"]+)"/.exec(pm[1]) || [])[1] || "";
        const rawVal = pm[2].trim();
        const isJson = /string\s*=\s*"false"/i.test(pm[1]) || pname === "arguments";
        let val: any = rawVal;
        if (isJson) { try { val = JSON.parse(rawVal); } catch { val = rawVal; } }
        if (pname === "arguments" && val && typeof val === "object" && !Array.isArray(val)) Object.assign(args, val);
        else if (pname) args[pname] = val;
      }
      if (name) actions.push({ action: name, arguments: args });
    }
    if (actions.length) {
      const visible = replyText
        .replace(invokeRe, "")
        .replace(/<\s*\/?\s*[｜|]*\s*DSML\s*[｜|]*\s*\/?\s*(?:calls|parameter|invoke)\b[^>]*>/gi, "")
        .trim();
      const payload: any = { status: "needs_results", actions };
      if (visible) payload.message = visible.slice(0, 1500);
      return parseMetaActionResponse(JSON.stringify(payload), tools);
    }
  }
  // A chat model that dislikes being told "JSON only" will happily write a normal answer with a
  // machine block at the end. Accept that shape before reaching for the strict one: the prose is
  // what the user reads, the block is what Kairo runs.
  const block = extractKairoBlock(replyText);
  if (block) return parseMetaActionResponse(JSON.stringify(block.payload), tools);
  const src = decodeCodeFence(replyText);
  let obj: any;
  try {
    obj = JSON.parse(src);
  } catch {
    const start = src.indexOf("{");
    const end = src.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        obj = JSON.parse(src.slice(start, end + 1));
      } catch {
        // No braces at all: this is a plain answer, not a broken envelope. Refusing it only teaches
        // the user that Kairo errors on ordinary prose.
        if (!src.includes("{") && opts.allowProse) return plainAnswer(replyText, tools);
        throw new Error("DeepSeek's response is not valid JSON.");
      }
    } else {
      if (!src.includes("{") && opts.allowProse) return plainAnswer(replyText, tools);
      throw new Error("DeepSeek's response is not valid JSON.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("DeepSeek's response must be one JSON object.");
  return parseMetaActionResponse(JSON.stringify(obj), tools);
}
