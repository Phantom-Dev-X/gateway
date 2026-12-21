import { parseDeepSeekActionReply } from "../deepseek-reply";
import { AnonMetaChat, closeTruncatedJson, repairJsonText, type MetaAnonClient } from "../meta-anon";
import type { ChatCallbacks, ChatRequestBody, ChatResult, CompleteResult, ModelProvider } from "./types";

const { buildChatGPTPrompt: buildPrompt } = require("../chatgpt-prompt.cjs") as {
  buildChatGPTPrompt: (messages: unknown[], tools: unknown[]) => string;
};

/**
 * Meta AI, anonymously — no Chrome, no account, no cookie, nothing to get rate limited by
 * account. The trade is that it is unofficial and it does not stream.
 *
 * Kairo's own `messages` are the memory: each turn sends the whole contract, so a dropped
 * socket or a fresh process costs nothing and there is no server session to lose. Meta's
 * socket-side context is per client instance, and one instance is kept per Kairo chat so
 * consecutive turns still benefit from it while it lasts.
 *
 * Reply handling is deliberately strict-then-repairing: Meta emits invalid JSON escapes
 * inside long file bodies (a real 57 KB reply died on `\$` at character 48,849), so every
 * reply is repaired before Kairo's normal validator sees it, and a reply that still fails
 * gets exactly one correction round rather than being thrown away.
 */
export class MetaAnonProvider implements ModelProvider {
  readonly backend = "meta_anon" as const;

  /** One Meta conversation per Kairo chat; created on first use, dropped when it breaks. */
  private readonly clients = new Map<string, MetaAnonClient>();

  /** Test seam: lets a test inject a fake client without touching the network. */
  constructor(private readonly makeClient: () => MetaAnonClient = () => new AnonMetaChat()) {}

  private clientFor(chatId: string): MetaAnonClient {
    let c = this.clients.get(chatId);
    if (!c) { c = this.makeClient(); this.clients.set(chatId, c); }
    return c;
  }

  private dropClient(chatId: string): void {
    try { this.clients.get(chatId)?.close(); } catch { /* already gone */ }
    this.clients.delete(chatId);
  }

  /** Forget every Meta conversation (used when a chat is deleted or the provider is reset). */
  resetMetaContext(): void {
    for (const id of [...this.clients.keys()]) this.dropClient(id);
  }

  async chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult> {
    const chatId = body.gateway_meta_chat_id || "default";
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) throw new Error("Nothing to send: the conversation is empty.");

    const prompt = buildPrompt(messages, tools);
    const parse = (raw: string) => parseDeepSeekActionReply(raw, tools);

    // AnonMetaChat repairs on the way out; repair again only if a raw reply slipped through,
    // then say so once, in a warning, instead of failing the turn over a cosmetic escape.
    let repairedTotal = 0;
    const clean = (reply: { text: string; repaired?: number }) => {
      repairedTotal += reply.repaired ?? 0;
      const again = repairJsonText(reply.text);
      repairedTotal += again.repaired;
      return again.text;
    };

    const reasonFor = (err: any) =>
      String((err && err.message) || err || "invalid reply").replace(/\s+/g, " ").slice(0, 400);

    /** Parse, restoring a missing envelope tail before giving up on the reply. */
    let tailRestored = "";
    const attempt = (text: string): ReturnType<typeof parse> | Error => {
      try {
        return parse(text);
      } catch (first: any) {
        // Meta sometimes stops one framing step early: full file, no closing `]}`.
        const tail = closeTruncatedJson(text);
        if (tail) {
          try {
            const ok = parse(tail.text);
            tailRestored = tail.added;
            return ok;
          } catch { /* fall through to the original reason */ }
        }
        return first;
      }
    };

    let reply: string;
    let parsed: ReturnType<typeof parse>;
    try {
      const first = await this.clientFor(chatId).ask(prompt, { signal });
      reply = clean(first);
      const outcome = attempt(reply);
      if (outcome instanceof Error) {
        // One correction round. Meta's failures here are formatting, not comprehension, and a
        // resend costs one round trip instead of the whole turn.
        callbacks.onChatGPTCorrection?.(reasonFor(outcome));
        const correction = [
          "Your last reply could not be used: " + reasonFor(outcome),
          "Send the SAME content again as exactly one bare JSON object. Keep every string intact but",
          "escape backslashes properly: inside a JSON string a backslash may only appear before \" \\ / b f n r t or u.",
          "No Markdown fences, no commentary.",
        ].join(" ");
        const second = await this.clientFor(chatId).ask(correction, { signal });
        reply = clean(second);
        const retry = attempt(reply);
        if (retry instanceof Error) {
          // The socket-side conversation is now polluted with a bad turn: start clean next time.
          this.dropClient(chatId);
          const snippet = reply.replace(/\s+/g, " ").slice(0, 160);
          throw new Error(
            `Meta AI returned an unusable reply twice (${reasonFor(retry)}). Nothing ran. ` +
            "Its answers are unofficial and occasionally malformed; press Continue to retry, or switch model. " +
            `It said: "${snippet}${reply.length > 160 ? "…" : ""}"`
          );
        } else {
          parsed = retry;
        }
      } else {
        parsed = outcome;
      }
    } catch (err: any) {
      if (err?.name === "AbortError") throw err;
      // A dead socket must not poison the next turn.
      this.dropClient(chatId);
      throw new Error(`Meta AI (anonymous) could not answer: ${reasonFor(err)}`);
    }

    // Not fatal — Meta escapes characters JSON does not escape (a real 57 KB reply had 5).
    if (repairedTotal > 0) console.warn(`[kairo] Meta AI (anonymous): repaired ${repairedTotal} invalid JSON escape(s)`);
    if (tailRestored) console.warn(`[kairo] Meta AI (anonymous): reply stopped early; restored "${tailRestored}" so the action could run`);
    const route = { group: "META_ANON" as const, label: "Meta AI · anonymous" } as any;
    callbacks.onRoute?.(route);
    // No token streaming upstream: hand the whole answer over in one delta so the chat fills in.
    if (parsed.content) callbacks.onDelta(parsed.content);

    return {
      content: parsed.content,
      reasoning: "",
      nativeReasoning: false,
      tool_calls: parsed.toolCalls,
      finish_reason: parsed.finishReason,
      route,
      modelName: "Meta AI (anonymous)",
    };
  }

  /** Background jobs (summaries, titles) use the same transport without tools. */
  async complete(_model: string, messages: unknown[], opts: { signal?: AbortSignal } = {}): Promise<CompleteResult> {
    const prompt = buildPrompt(messages as any[], []);
    const key = "__complete__";
    const r = await this.clientFor(key).ask(prompt, { signal: opts.signal });
    return { text: r.text.trim(), model: "meta-anon" };
  }
}
