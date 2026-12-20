/**
 * DeepSeek reply parsing — the JSON action contract, plus the native DSML markup
 * DeepSeek sometimes leaks instead of the agreed JSON.
 *
 * Kept in its own module (split out of the removed multi-account worker runner) so the
 * provider and any future orchestration can share one validator. Validation itself is
 * delegated to the shared Meta action parser.
 */
import { parseMetaActionResponse } from "./meta";

function decodeCodeFence(s: string): string {
  const m = /^```(\w*)\r?\n([\s\S]*?)\r?\n?```$/.exec(String(s).trim());
  return m ? m[2] : s;
}

/**
 * Parse one DeepSeek action reply: the Kairo JSON contract, or the native DSML
 * tool-call markup DeepSeek sometimes leaks (translated into the same shape).
 * Throws with plain-worded errors; validation is the shared Meta action parser.
 */
export function parseDeepSeekActionReply(raw: string, tools: any[]): ReturnType<typeof parseMetaActionResponse> {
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
        throw new Error("DeepSeek's response is not valid JSON.");
      }
    } else {
      throw new Error("DeepSeek's response is not valid JSON.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("DeepSeek's response must be one JSON object.");
  return parseMetaActionResponse(JSON.stringify(obj), tools);
}
