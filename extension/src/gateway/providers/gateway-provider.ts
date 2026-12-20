import { GatewayChatError, IncompleteStreamError, TOOL_REJECTION } from "../errors";
import { parseGatewayRoute, readUsage } from "../usage";
import { ThinkTagSplitter, reasoningFromDelta, splitGatewayTag } from "../reasoning";
import type { ChatCallbacks, ChatRequestBody, ChatResult, CompleteResult, ModelProvider, ProviderContext } from "./types";

/**
 * OPUS / SONNET / HAIKU through the local gateway server: an OpenAI-compatible
 * streaming endpoint that routes each group to its configured provider/model.
 */
export class GatewayProvider implements ModelProvider {
  readonly backend = "gateway" as const;
  constructor(private readonly ctx: ProviderContext) {}

  async chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult> {
    const { onDelta, onReasoning, onRoute } = callbacks;
    const res = await fetch(`${this.ctx.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => res.statusText);
      let body: any;
      try { body = JSON.parse(errText); } catch { body = null; }
      const info = body?.error;
      const attempts = Array.isArray(info?.attempts) ? info.attempts : [];
      const rateLimited = res.status === 429 || attempts.some((a: any) => a?.status === 429 || /\bTPM\b|tokens per minute/i.test(String(a?.reason || ""))) || /\bTPM\b|tokens per minute|rate.?limit/i.test(String(info?.message || ""));
      throw new GatewayChatError(`Gateway error ${res.status}: ${String(info?.message || errText).slice(0, 500)}`, rateLimited);
    }

    const contextWindow = Number(res.headers.get("x-gateway-context-window")) || undefined;
    const modelName = res.headers.get("x-gateway-model") || undefined;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const splitter = new ThinkTagSplitter();
    let buf = "";
    let content = "";
    let reasoning = "";
    let nativeReasoning = false;
    // Accumulate tool_calls by index — OpenAI splits `function.arguments` across chunks.
    const toolAcc = new Map<number, { id: string; name: string; arguments: string; extra_content?: unknown }>();
    let finish_reason: string | null = null;
    // [DONE] also means the reply is complete (some providers never send a finish_reason).
    let sawDone = false;

    // The gateway prefixes its routing label ("*[BUILD | SONNET -> Groq / qwen]*") to the first
    // content chunk. Kairo shows it as a model chip, so it is taken out of the answer text.
    let firstContent = true;
    let route: import("../types").GatewayRoute | undefined;
    let usage: import("../types").TokenUsage | undefined;
    let leading = true;
    const emit = (part: { text: string; thinking: string }) => {
      if (part.thinking) { reasoning += part.thinking; onReasoning?.(part.thinking); }
      let text = part.text;
      if (leading) { text = text.replace(/^\s+/, ""); if (text) leading = false; }
      if (text) { content += text; onDelta(text); }
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (data === "[DONE]") { sawDone = true; return; }
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      if (json?.error) {
        const reason = String(json.error.message || json.error);
        // The provider rejected its own reply before anything arrived (e.g. it called tools that do
        // not exist): retried with a hint by the agent. Anything else that breaks a reply off midway
        // (the connection closed: "terminated", reset, timeout…) is an interrupted reply: what arrived
        // is kept and the next model carries on, instead of the turn failing with the raw error.
        if (!content.trim() && !toolAcc.size && TOOL_REJECTION.test(reason)) throw new Error(`Gateway stream error: ${reason}`);
        throw new IncompleteStreamError(content, toolAcc.size > 0, reason);
      }
      if (json?.usage && typeof json.usage === "object") usage = readUsage(json.usage);
      const choice = json?.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finish_reason = choice.finish_reason;
      const delta = choice.delta || {};
      const think = reasoningFromDelta(delta);
      if (think) { if (think.trim()) nativeReasoning = true; emit({ text: "", thinking: think }); }
      if (typeof delta.content === "string" && delta.content) {
        let piece = delta.content;
        if (firstContent) {
          firstContent = false;
          const split = splitGatewayTag(piece);
          if (split.tag) { route = parseGatewayRoute(split.tag); piece = split.rest; if (route) onRoute?.(route); }
        }
        if (piece) emit(splitter.push(piece));
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === "number" ? tc.index : 0;
          let entry = toolAcc.get(idx);
          if (!entry) {
            entry = { id: "", name: "", arguments: "" };
            toolAcc.set(idx, entry);
          }
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (typeof tc.function?.arguments === "string") {
            entry.arguments += tc.function.arguments;
          }
          // Provider metadata that must be replayed verbatim (e.g. Gemini 3 thought signatures).
          if (tc.extra_content) entry.extra_content = tc.extra_content;
        }
      }
    };

    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (err: any) {
        // The connection to the gateway dropped mid-reply (Node reports "terminated"). Stop pressed
        // by the user stays a stop; otherwise it is an interrupted reply the next model carries on.
        if (signal?.aborted) throw err;
        throw new IncompleteStreamError(content, toolAcc.size > 0, String(err?.message || err || "connection lost"));
      }
      const { done, value } = next;
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const part of parts) handleLine(part);
    }
    if (buf) handleLine(buf);
    emit(splitter.flush());

    if (!finish_reason && sawDone) finish_reason = toolAcc.size > 0 ? "tool_calls" : "stop";
    if (!finish_reason) throw new IncompleteStreamError(content, toolAcc.size > 0);
    const tool_calls = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({
        id: v.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        name: v.name,
        arguments: v.arguments,
        ...(v.extra_content ? { extra_content: v.extra_content } : {}),
      }))
      .filter((t) => t.name);

    return { content, reasoning, nativeReasoning, tool_calls, finish_reason, route, usage, contextWindow, modelName };
  }

  /**
   * One reply without streaming. `reasoning`: ask the provider to return its thinking too; it comes
   * back as `thinking` (with any <think> text), never inside `text`.
   */
  async complete(model: string, messages: unknown[], opts: { signal?: AbortSignal; maxTokens?: number; reasoning?: boolean } = {}): Promise<CompleteResult> {
    const res = await fetch(`${this.ctx.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model, messages, stream: false, max_tokens: opts.maxTokens ?? 1500, gateway_preserve_prompt: true, ...(opts.reasoning ? { gateway_reasoning: true } : {}) }),
      signal: opts.signal,
    });
    if (!res.ok) throw new GatewayChatError(`Gateway error ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`, res.status === 429);
    const data: any = await res.json();
    const raw = data?.choices?.[0]?.message?.content;
    const content = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((p: any) => p?.text || "").join("") : "";
    const tag = /^\s*\*\[([^\]]*)\]\*\s*/.exec(content);
    const route = tag ? parseGatewayRoute(tag[0]) : undefined;
    const body = content.slice(tag ? tag[0].length : 0);
    const text = body.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    const message = data?.choices?.[0]?.message || {};
    const native = [message.reasoning_content, message.reasoning].find((r: unknown) => typeof r === "string" && r.trim()) as string | undefined;
    const inline = [...body.matchAll(/<think>([\s\S]*?)<\/think>/g)].map((m) => m[1].trim()).filter(Boolean);
    const thinking = [native?.trim(), ...inline].filter(Boolean).join("\n\n");
    const u = data?.usage;
    return {
      text,
      ...(thinking ? { thinking } : {}),
      ...(typeof data?.choices?.[0]?.finish_reason === "string" ? { finishReason: data.choices[0].finish_reason } : {}),
      model: res.headers.get("x-gateway-model") || route?.label,
      usage: readUsage(u),
    };
  }
}
