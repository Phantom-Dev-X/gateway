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

const OPEN_TAGS = ["<think>", "<thinking>", "<thought>"];
const CLOSE_FOR: Record<string, string> = { "<think>": "</think>", "<thinking>": "</thinking>", "<thought>": "</thought>" };
const MAX_TAG = Math.max(...OPEN_TAGS.map((t) => t.length), ...Object.values(CLOSE_FOR).map((t) => t.length));

/** Streams content and separates inline thinking tags from visible text, across chunk boundaries. */
export class ThinkTagSplitter {
  private buf = "";
  private closeTag: string | null = null;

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
    return this.closeTag !== null;
  }

  private drain(final: boolean): { text: string; thinking: string } {
    let text = "";
    let thinking = "";
    for (;;) {
      if (this.closeTag) {
        const end = this.buf.indexOf(this.closeTag);
        if (end >= 0) {
          thinking += this.buf.slice(0, end);
          this.buf = this.buf.slice(end + this.closeTag.length);
          this.closeTag = null;
          continue;
        }
        const keep = final ? 0 : partialSuffixLength(this.buf, [this.closeTag]);
        thinking += this.buf.slice(0, this.buf.length - keep);
        this.buf = this.buf.slice(this.buf.length - keep);
        break;
      }
      let first = -1;
      let tag = "";
      for (const t of OPEN_TAGS) {
        const i = this.buf.indexOf(t);
        if (i >= 0 && (first < 0 || i < first)) { first = i; tag = t; }
      }
      if (first >= 0) {
        text += this.buf.slice(0, first);
        this.buf = this.buf.slice(first + tag.length);
        this.closeTag = CLOSE_FOR[tag];
        continue;
      }
      const keep = final ? 0 : partialSuffixLength(this.buf, OPEN_TAGS);
      text += this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      break;
    }
    return { text, thinking };
  }
}

/** Length of the longest suffix of `s` that is a proper prefix of one of `tags`. */
function partialSuffixLength(s: string, tags: string[]): number {
  const max = Math.min(s.length, MAX_TAG - 1);
  for (let len = max; len > 0; len--) {
    const tail = s.slice(s.length - len);
    if (tags.some((t) => t.startsWith(tail))) return len;
  }
  return 0;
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
