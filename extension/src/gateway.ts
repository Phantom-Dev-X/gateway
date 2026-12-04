import { GatewayMode, GatewayState } from "./types";
import { ThinkTagSplitter, reasoningFromDelta, splitGatewayTag } from "./reasoning";

export class GatewayChatError extends Error {
  constructor(message: string, public readonly rateLimited: boolean) { super(message); }
}

export class GatewayClient {
  constructor(private baseUrl: string) {}

  setUrl(url: string) {
    this.baseUrl = url.replace(/\/+$/, "");
  }

  get url() {
    return this.baseUrl;
  }

  async health(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal, headers: { Accept: "application/json" } });
      return res.ok;
    } catch {
      return false;
    }
  }

  async getState(signal?: AbortSignal): Promise<GatewayState | null> {
    try {
      const res = await fetch(`${this.baseUrl}/api/state`, { signal, headers: { Accept: "application/json" } });
      if (!res.ok) return null;
      return (await res.json()) as GatewayState;
    } catch {
      return null;
    }
  }

  async setMode(mode: GatewayMode, signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
        signal,
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async analyzeImage(dataUrl: string, filename: string, provider: "groq" | "openrouter" | "cloudflare", signal?: AbortSignal): Promise<{ imageId: string; cached: boolean }> {
    const res = await fetch(`${this.baseUrl}/api/images/analyze`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl, filename, provider }), signal,
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Image analysis failed: ${body.error || res.statusText}`);
    if (!/^image_[a-f0-9]{64}$/.test(body.imageId || "")) throw new Error("Gateway returned an invalid image ID.");
    return { imageId: body.imageId, cached: Boolean(body.cached) };
  }

  async imageInspectionStatus(imageId: string, question: string, signal?: AbortSignal): Promise<{ cached: boolean; provider: string; filename: string }> {
    if (!/^image_[a-f0-9]{64}$/.test(imageId)) throw new Error("Invalid image ID.");
    const res = await fetch(`${this.baseUrl}/api/images/${imageId}/inspection-status`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question }), signal,
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Image inspection unavailable: ${body.error || res.statusText}`);
    return { cached: body.cached === true, provider: String(body.provider || "unknown"), filename: String(body.filename || "image") };
  }

  async planRequest(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
    const res = await fetch(`${this.baseUrl}/api/plans${path}`, {
      method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal,
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Plan API ${res.status}: ${data.error || res.statusText}`);
    return data;
  }

  /**
   * Stream a chat completion. Invokes onDelta for visible content text, onReasoning for the
   * model's thinking (native reasoning fields or inline <think> tags), and returns the fully
   * accumulated assistant message (content + reasoning + tool_calls).
   */
  async chatStream(
    body: {
      model: string;
      messages: unknown[];
      tools?: unknown[];
      tool_choice?: unknown;
      stream: true;
      gateway_plan_stage?: boolean;
      gateway_turn_id?: string;
      gateway_preserve_prompt?: boolean;
      gateway_reasoning?: boolean;
    },
    onDelta: (text: string) => void,
    signal?: AbortSignal,
    onReasoning?: (text: string) => void
  ): Promise<{
    content: string;
    reasoning: string;
    /** True when the provider streamed reasoning through a native field (not <think> tags in the text). */
    nativeReasoning: boolean;
    tool_calls: { id: string; name: string; arguments: string; extra_content?: unknown }[];
    finish_reason: string | null;
  }> {
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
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

    // The gateway prefixes its model label to the first content chunk. Hold it back until real
    // answer text starts, so it never splits the thoughts (native reasoning + <think>) in two.
    let firstContent = true;
    let heldTag = "";
    const emit = (part: { text: string; thinking: string }) => {
      if (part.thinking) { reasoning += part.thinking; onReasoning?.(part.thinking); }
      let text = part.text;
      if (heldTag) {
        if (!text.trim()) return;
        text = `${heldTag}\n\n${text.replace(/^\s+/, "")}`;
        heldTag = "";
      }
      if (text) { content += text; onDelta(text); }
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      if (json?.error) throw new Error(`Gateway stream error: ${String(json.error.message || json.error)}`);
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
          if (split.tag) { heldTag = split.tag; piece = split.rest; }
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
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const part of parts) handleLine(part);
    }
    if (buf) handleLine(buf);
    emit(splitter.flush());

    if (!finish_reason) throw new Error("Gateway stream ended without a completion reason; response may be incomplete.");
    const tool_calls = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({
        id: v.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        name: v.name,
        arguments: v.arguments,
        ...(v.extra_content ? { extra_content: v.extra_content } : {}),
      }))
      .filter((t) => t.name);

    return { content, reasoning, nativeReasoning, tool_calls, finish_reason };
  }

  async completeTurn(turnId: string): Promise<void> {
    try {
      await fetch(`${this.baseUrl}/api/turns/${encodeURIComponent(turnId)}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // The gateway also expires abandoned turn state automatically.
    }
  }
}
