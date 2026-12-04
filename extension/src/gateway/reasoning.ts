/**
 * Reasoning ("thinking") extraction for streamed chat completions.
 *
 * Providers return reasoning in different places:
 *   - delta.reasoning_content            (DeepSeek, Gemini REST adapter, many vLLM hosts)
 *   - delta.reasoning                    (Groq gpt-oss / parsed Qwen, OpenRouter, Cerebras)
 *   - delta.reasoning_details[]          (OpenRouter structured reasoning)
 *   - delta.thinking                     (some Anthropic-style bridges)
 *   - inline <think>…</think> / <thinking>…</thinking> / <thought>…</thought> tags in content
 *     (DeepSeek R1 on some hosts, raw Qwen, Gemini OpenAI-compat thought summaries, and any
 *     model that follows our "think before acting" instruction without native reasoning).
 */

/**
 * Thinking tags are matched loosely: models (and some providers) write them as `<Think>`,
 * `< think >`, `&lt;think&gt;` or with invisible characters inside (`<\u200bthink>`). An exact
 * match let those through as answer text, so the user saw the raw block.
 */
const TAG_NAMES = ["think", "thinking", "thought"];
/** Whitespace plus invisible characters (zero-width space/joiners, word joiner, BOM, soft hyphen). */
const GAP = "[\\s\\u200b-\\u200d\\u2060\\ufeff\\u00ad]*";
const LT = "(?:<|&lt;|&#0*60;|&#x0*3c;)";
const GT = "(?:>|&gt;|&#0*62;|&#x0*3e;)";
const OPEN_RE = new RegExp(`${LT}${GAP}(${TAG_NAMES.join("|")})${GAP}${GT}`, "i");
const closeRe = (name: string) => new RegExp(`${LT}${GAP}\\/${GAP}${name}${GAP}${GT}`, "i");
/** Longest a tag can be (with entities and a few invisible characters), for holding back partial tags. */
const MAX_PARTIAL = 40;

/**
 * Length of a trailing fragment that may still become a tag once the next chunk arrives
 * (`<`, `<thi`, `&lt;/thin`, `<\u200b`…), so it is held back instead of shown.
 */
function partialTagLength(s: string, closing: boolean): number {
  const from = Math.max(0, s.length - MAX_PARTIAL);
  for (let i = from; i < s.length; i++) {
    if (s[i] !== "<" && s[i] !== "&") continue;
    const tail = s.slice(i);
    if (couldBecomeTag(tail, closing)) return tail.length;
  }
  return 0;
}

function couldBecomeTag(tail: string, closing: boolean): boolean {
  // The opening "<" / "&lt;" (possibly still incomplete).
  const lead = /^(?:<|&(?:l(?:t(?:;)?)?)?|&#(?:x0*3?c?|0*6?0?);?)/i.exec(tail);
  if (!lead) return false;
  let rest = tail.slice(lead[0].length);
  if (lead[0] !== "<" && !/;$/.test(lead[0])) return rest === ""; // "&l" etc. must be at the very end
  rest = rest.replace(/^[\s\u200b-\u200d\u2060\ufeff\u00ad]*/, "");
  if (closing) {
    if (rest === "") return true;
    if (rest[0] !== "/") return false;
    rest = rest.slice(1).replace(/^[\s\u200b-\u200d\u2060\ufeff\u00ad]*/, "");
  }
  const word = /^[a-z]*/i.exec(rest)![0].toLowerCase();
  const after = rest.slice(word.length);
  if (after === "") return TAG_NAMES.some((n) => n.startsWith(word));
  // Complete name followed by invisible characters / part of the closing ">" or "&gt;".
  if (!TAG_NAMES.includes(word)) return false;
  return /^[\s\u200b-\u200d\u2060\ufeff\u00ad]*(?:&(?:g(?:t)?)?|&#(?:x0*3?|0*6?))?$/i.test(after);
}

/** Streams content and separates inline thinking tags from visible text, across chunk boundaries. */
export class ThinkTagSplitter {
  private buf = "";
  private close: RegExp | null = null;

  /** Feed a content delta. Returns the visible text and thinking text found so far. */
  push(chunk: string): { text: string; thinking: string } {
    this.buf += chunk;
    return this.drain(false);
  }

  /** Flush whatever is buffered at end of stream. */
  flush(): { text: string; thinking: string } {
    return this.drain(true);
  }

  get insideThinking(): boolean {
    return this.close !== null;
  }

  private drain(final: boolean): { text: string; thinking: string } {
    let text = "";
    let thinking = "";
    for (;;) {
      if (this.close) {
        const m = this.close.exec(this.buf);
        if (m) {
          thinking += this.buf.slice(0, m.index);
          this.buf = this.buf.slice(m.index + m[0].length);
          this.close = null;
          continue;
        }
        const keep = final ? 0 : partialTagLength(this.buf, true);
        thinking += this.buf.slice(0, this.buf.length - keep);
        this.buf = this.buf.slice(this.buf.length - keep);
        break;
      }
      const m = OPEN_RE.exec(this.buf);
      if (m) {
        text += this.buf.slice(0, m.index);
        this.buf = this.buf.slice(m.index + m[0].length);
        this.close = closeRe(m[1].toLowerCase());
        continue;
      }
      const keep = final ? 0 : partialTagLength(this.buf, false);
      text += this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      break;
    }
    return { text, thinking };
  }
}

/**
 * Remove inline thinking blocks from a finished text (e.g. an answer saved by an older version,
 * or one that reached history before splitting). Returns the visible text and the thinking.
 */
export function splitThinking(text: string): { text: string; thinking: string } {
  const s = new ThinkTagSplitter();
  const a = s.push(String(text || ""));
  const b = s.flush();
  return { text: a.text + b.text, thinking: a.thinking + b.thinking };
}

/** Pull reasoning text out of one streamed `delta` object, whatever the provider's field name. */
export function reasoningFromDelta(delta: any): string {
  if (!delta || typeof delta !== "object") return "";
  let out = "";
  if (typeof delta.reasoning_content === "string") out += delta.reasoning_content;
  else if (typeof delta.reasoning === "string") out += delta.reasoning;
  else if (typeof delta.thinking === "string") out += delta.thinking;
  // OpenRouter sends both `reasoning` and `reasoning_details`; only use details when the plain field is absent.
  if (!out && Array.isArray(delta.reasoning_details)) {
    for (const d of delta.reasoning_details) {
      if (typeof d?.text === "string") out += d.text;
      else if (typeof d?.summary === "string") out += d.summary;
    }
  }
  return out;
}

/** The gateway prefixes the first content chunk with "*[MODE | GROUP -> Model]*\n\n" for display. */
const GATEWAY_TAG_RE = /^\s*\*\[(?:PLAN|BUILD) \| [A-Z]+ -> [^\]\n]*\]\*\s*/;

export function stripGatewayTag(text: string): string {
  return text.replace(GATEWAY_TAG_RE, "");
}

export function extractGatewayTag(text: string): string | null {
  const m = GATEWAY_TAG_RE.exec(text);
  return m ? m[0].trim() : null;
}

/** Split the gateway display tag off the start of a content chunk. */
export function splitGatewayTag(text: string): { tag: string; rest: string } {
  const m = GATEWAY_TAG_RE.exec(text);
  return m ? { tag: m[0].trim(), rest: text.slice(m[0].length) } : { tag: "", rest: text };
}
