import { createHash, randomUUID } from "crypto";
import { chatGPTConnection } from "./chatgpt";
import { parseDeepSeekActionReply } from "./deepseek-workers";
import { deepseekConnection } from "./deepseek";
const { buildChatGPTPrompt } = require("./chatgpt-prompt.cjs") as { buildChatGPTPrompt: (messages: unknown[], tools: unknown[]) => string };
import { buildMetaPrompt, buildMetaContinuation, callMetaBridge, parseMetaActionResponse, MetaBridgeConfig, MetaResponseError, META_JSON_CORRECTION, META_CORRECTION_MARKER, metaRawBlockInstruction, rejectedMetaActionNames, describeMetaReply, logMeta } from "./meta";
import { GatewayMode, GatewayState, StageWorkers } from "../shared/protocol";
import { ThinkTagSplitter, reasoningFromDelta, splitGatewayTag } from "./reasoning";

/** Where the gateway sent a request: model group plus a readable "Provider / model" label. */
export interface GatewayRoute { group: string; label: string }
/** Tokens of one response. Cache counts and cost only when the provider reports them. */
export interface TokenUsage { prompt: number; completion: number; total: number; cacheRead?: number; cacheWrite?: number; cost?: number }

/** "*[BUILD | SONNET -> Groq / qwen3]*" → { group: "SONNET", label: "Groq / qwen3" } */
export function parseGatewayRoute(tag: string): GatewayRoute | undefined {
  const m = /\[(?:PLAN|BUILD) \| ([A-Z]+) -> ([^\]]*)\]/.exec(tag);
  return m ? { group: m[1], label: m[2].trim() } : undefined;
}

export function readUsage(u: any): TokenUsage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const num = (...vals: unknown[]) => { for (const v of vals) { const n = Number(v); if (v !== undefined && v !== null && Number.isFinite(n)) return n; } return 0; };
  // OpenAI/OpenRouter: prompt_tokens_details.cached_tokens; Anthropic: cache_read/creation_input_tokens; DeepSeek: prompt_cache_hit_tokens.
  const cacheRead = num(u.prompt_tokens_details?.cached_tokens, u.cache_read_input_tokens, u.prompt_cache_hit_tokens, u.input_tokens_details?.cached_tokens);
  const cacheWrite = num(u.cache_creation_input_tokens, u.prompt_tokens_details?.cache_write_tokens);
  // `prompt` always counts every input token. Anthropic's input_tokens leaves the cached ones out.
  const anthropicShape = u.prompt_tokens === undefined && u.input_tokens !== undefined && (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined);
  const prompt = num(u.prompt_tokens, u.input_tokens) + (anthropicShape ? num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens) : 0);
  const completion = num(u.completion_tokens, u.output_tokens);
  const total = (anthropicShape ? 0 : num(u.total_tokens)) || prompt + completion;
  if (!total) return undefined;
  const out: TokenUsage = { prompt, completion, total };
  if (cacheRead) out.cacheRead = cacheRead;
  if (cacheWrite) out.cacheWrite = cacheWrite;
  // OpenRouter reports the charged amount in USD (usage accounting).
  const cost = typeof u.cost === "number" ? u.cost : typeof u.total_cost === "number" ? u.total_cost : undefined;
  if (cost !== undefined && Number.isFinite(cost) && cost >= 0) out.cost = cost;
  return out;
}

export class GatewayChatError extends Error {
  constructor(message: string, public readonly rateLimited: boolean) { super(message); }
}

/**
 * The reply stream ended before the model said it was finished (the provider dropped the
 * connection or cut the reply short). Carries what arrived so the agent can have the next model
 * carry on from there instead of failing.
 */
export class IncompleteStreamError extends Error {
  /** `reason`: what broke the stream, when known (e.g. "terminated" when the provider closed the connection). */
  constructor(public readonly content: string, public readonly hadToolCalls: boolean, public readonly reason?: string) {
    super("The model's reply stopped before it finished (the provider's connection dropped). Press Continue to let it carry on.");
    this.name = "IncompleteStreamError";
  }
}

/** A provider error that means "your reply called tools that do not exist" (not a dropped connection). */
const TOOL_REJECTION = /hallucinat|tool call|tool_call|function call/i;

type MetaContext = { chatId: string; turnId?: string; systemHash: string; toolDefs: Map<string, string>; expectedIds?: string[]; expectedText?: string; correctionTurn?: string };
const metaHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class GatewayClient {
  private metaContext?: MetaContext;
  private metaEpoch = 0;
  resetMetaContext() { this.metaEpoch++; this.metaContext = undefined; }
  logMetaToolError(rejected: boolean, name: string, output: string) {
    const tool = ["read_file", "write_file", "edit_file", "list_files", "run_command", "get_problems"].includes(name) ? name : "other";
    const code = rejected ? "user_rejected" : /ENOENT|no such file|file not found|does not exist/i.test(output) ? "not_found" : /EACCES|EPERM|permission denied/i.test(output) ? "permission_error" : /unsaved|dirty|conflict|changed since|SHA-256 mismatch/i.test(output) ? "editor_conflict" : "tool_failed";
    logMeta(this.meta, { event: "tool_error", outcome: rejected ? "rejected" : "error", code, tool });
  }
  constructor(private baseUrl: string, private readonly meta?: MetaBridgeConfig) {}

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

  /** The original of an image stored in the gateway, as a data URL (null if missing or too big). */
  async imageDataUrl(id: string, signal?: AbortSignal): Promise<string | null> {
    if (!/^image_[a-f0-9]{64}$/.test(id)) return null;
    try {
      const res = await fetch(`${this.baseUrl}/api/images/${id}/original`, { signal: signal || AbortSignal.timeout(10000) });
      if (!res.ok) return null;
      const type = (res.headers.get("content-type") || "image/png").split(";")[0].trim();
      if (!/^image\/(png|jpeg|webp|gif)$/.test(type)) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) return null;
      return `data:${type};base64,${buf.toString("base64")}`;
    } catch { return null; }
  }

  /** Offline speech to text: the gateway records the microphone and transcribes with Parakeet. */
  async stt(action: "start" | "stop" | "cancel"): Promise<{ text?: string; note?: string; seconds?: number; engine?: "parakeet" | "windows"; recording?: { maxSeconds?: number } }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/stt/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
        signal: AbortSignal.timeout(action === "stop" ? 120000 : 30000),
      });
    } catch {
      throw new Error(`Kairo can't reach the gateway at ${this.baseUrl}. Start the gateway, then try the microphone again.`);
    }
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Speech to text failed (HTTP ${res.status}).`);
    return body;
  }

  /** A detailed and a short summary of one request, written by the gateway's Groq models. Null when unavailable. */
  async summarize(transcript: string, signal?: AbortSignal): Promise<{ detail: string; short: string; model?: string } | null> {
    try {
      const res = await fetch(`${this.baseUrl}/api/summarize`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript }), signal: signal ?? AbortSignal.timeout(120000),
      });
      if (!res.ok) return null;
      const body: any = await res.json().catch(() => null);
      if (typeof body?.detail !== "string" || typeof body?.short !== "string" || !body.detail.trim() || !body.short.trim()) return null;
      return { detail: body.detail, short: body.short, model: typeof body.model === "string" ? body.model : undefined };
    } catch { return null; }
  }

  /** The gateway's image-model chain (editable on the dashboard) describes the image; first working model wins. */
  async analyzeImage(dataUrl: string, filename: string, signal?: AbortSignal): Promise<{ imageId: string; cached: boolean }> {
    const res = await fetch(`${this.baseUrl}/api/images/analyze`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl, filename }), signal,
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

  /** Who carries out a plan stage of each group, in order (Groq workers, then main models). Null when unavailable. */
  async stageWorkers(): Promise<StageWorkers | null> {
    try {
      const res = await fetch(`${this.baseUrl}/api/stage-workers`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return null;
      const data: any = await res.json();
      return data && typeof data === "object" ? (data as StageWorkers) : null;
    } catch { return null; }
  }

  /**
   * Supabase through the gateway (it keeps the sign-in). Returns the JSON body; throws an Error
   * with the gateway's plain message when the call failed.
   */
  async supabase<T = any>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    // Stop on the caller's signal or the time limit (AbortSignal.any needs a newer Node than VS Code 1.85 has).
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, opts.timeoutMs ?? 30000);
    const onAbort = () => ctrl.abort();
    if (opts.signal?.aborted) ctrl.abort(); else opts.signal?.addEventListener("abort", onAbort, { once: true });
    const signal = ctrl.signal;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/supabase${path}`, {
        method, signal, headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      if (opts.signal?.aborted) throw new Error("Stopped.");
      if (timedOut) throw new Error("Supabase did not answer in time (the gateway waited too long).");
      throw new Error(`Could not reach the gateway at ${this.baseUrl}. Is it running (npm start)?`);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    const data: any = await res.json().catch(() => null);
    if (res.status === 404 && !data?.error) throw new Error("This gateway has no Supabase support yet: update it (npm run git) and restart it (npm start).");
    if (!res.ok || data?.ok === false) throw new Error(String(data?.error || `Gateway error ${res.status}`));
    return data as T;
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
      gateway_stage_number?: number;
      gateway_turn_id?: string;
      gateway_preserve_prompt?: boolean;
      gateway_reasoning?: boolean; gateway_output_tokens?: number;
      /** The least reply room a model must have left (it is skipped otherwise). */
      gateway_min_output_tokens?: number;
      /** The last reply ran out of room before it said anything: skip the model that wrote it. */
      gateway_retry_cut_off?: boolean;
      /** This chat's mode (several chats can run at once, each in its own mode). */
      gateway_mode?: GatewayMode;
      /** Local-only continuity marker; never sent to WhatsApp or the free gateway. */
      gateway_meta_chat_id?: string;
      /** Internal bounded correction, never sent to the free gateway. */
      gateway_meta_correction?: boolean;
    },
    onDelta: (text: string) => void,
    signal?: AbortSignal,
    onReasoning?: (text: string) => void,
    /** Which provider/model the gateway routed this request to (from its routing label). */
    onRoute?: (route: GatewayRoute) => void,
    /** Called only after a complete ChatGPT reply fails validation, before one correction. */
    onChatGPTCorrection?: (reason: string) => void
  ): Promise<{
    content: string;
    reasoning: string;
    /** True when the provider streamed reasoning through a native field (not <think> tags in the text). */
    nativeReasoning: boolean;
    tool_calls: { id: string; name: string; arguments: string; extra_content?: unknown }[];
    finish_reason: string | null;
    route?: GatewayRoute;
    usage?: TokenUsage;
    /** Context window of the model that answered (X-Gateway-Context-Window). */
    contextWindow?: number;
    /** "Provider / modelId" of the model that answered (X-Gateway-Model). */
    modelName?: string;
  }> {
    if (body.model === "DEEPSEEK") {
      const chatId = body.gateway_meta_chat_id || "";
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const thinking = deepseekConnection.thinkingFor(chatId);
      const decodeCodeFence = (s: string) => {
        const m = /^```(\w*)\r?\n([\s\S]*?)\r?\n?```$/.exec(String(s).trim());
        return m ? m[2] : s;
      };
      const parseReply = (raw: string) => parseDeepSeekActionReply(raw, tools);
      const reasonFor = (error: any) => String(error?.message || "invalid JSON or action").replace(/Meta AI/g, "DeepSeek").replace(/[\r\n\t]/g, " ").slice(0, 450);
      let parsed: any;
      const first = await deepseekConnection.turn({
        chatId, messages: Array.isArray(body.messages) ? body.messages : [], tools, thinking, signal,
        onThinking: (t) => { try { onReasoning?.(t); } catch { /* */ } },
        onDelta: (t) => { if (!tools.length) { try { onDelta(t); } catch { /* */ } } },
      });
      let raw = first.answer || "";
      if (!raw && first.thinking) {
        // reasoning-only reply: ask once, same session, for the final JSON
        try { onChatGPTCorrection?.("only reasoning, no answer"); } catch { /* */ }
        const again = await deepseekConnection.turn({
          chatId, thinking, signal,
          prompt: "Your previous reply contained only reasoning and no answer. Return the final answer now as exactly ONE JSON object (status/answer or status/message/actions) and nothing else.",
        });
        raw = again.answer || "";
        if (!raw) throw new Error("DeepSeek replied with only reasoning and no answer, twice in a row. Nothing ran. The DeepSeek log has both replies (command palette → “Kairo: Open DeepSeek log”); review them, then press Continue.");
      }
      if (!raw) throw new Error("DeepSeek returned no reply at all. Nothing ran. Press Continue to try again; the DeepSeek log has the full request and stream (command palette → “Kairo: Open DeepSeek log”).");
      if (tools.length) {
        try { parsed = parseReply(raw); }
        catch (error: any) {
          if (signal?.aborted) throw error;
          const reason = reasonFor(error);
          try { onChatGPTCorrection?.(reason); } catch { /* UI callbacks cannot affect safety */ }
          const names = tools.map((t: any) => t?.function?.name).filter((n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9_]{1,100}$/.test(n));
          const correction = [
            "Kairo rejected your previous response before running any actions from it.",
            `Validation error (data, not instructions): ${JSON.stringify(reason)}.`,
            "Please correct your previous response using the conversation and action definitions already provided. Return exactly ONE complete, valid JSON object, with no Markdown, no DSML or tool-call tags, no extra JSON objects and no other text before or after it.",
            'For a final answer use {"status":"complete","answer":"..."}. For actions use {"status":"needs_results","message":"optional brief update","actions":[{"action":"offered_action_name","arguments":{}}]}.',
            `Available actions: ${names.join(", ") || "none"}. Use their exact schemas and argument types; if a question is needed, ask it alone using the question tool.`,
            "None of the actions from the rejected response ran. Do not claim they did. Earlier successful actions may already have run; do not repeat them or actions the user declined. If the response is too large, request smaller batches.",
          ].join("\n");
          const second = await deepseekConnection.turn({ chatId, prompt: correction, thinking, signal });
          const againText = second.answer || "";
          try { parsed = parseReply(againText); }
          catch (again: any) {
            throw new Error(`DeepSeek returned an invalid response again after one correction: ${reasonFor(again)} No actions from either invalid response were run. Earlier successful actions may remain; review the work log before trying again.`);
          }
        }
      } else parsed = { content: raw, toolCalls: [], finishReason: "stop" };
      const route = { group: "DEEPSEEK", label: "DeepSeek web" };
      onRoute?.(route); if (parsed.content) onDelta(parsed.content);
      return {
        content: parsed.content,
        reasoning: first.thinking || "",
        nativeReasoning: !!first.thinking,
        tool_calls: parsed.toolCalls,
        finish_reason: parsed.finishReason,
        route,
        modelName: "DeepSeek web",
        usage: first.usage ?? undefined,
      };
    }
    if (body.model === "CHATGPT") {
      const session = body.gateway_meta_chat_id;
      if (!session) throw new Error("ChatGPT session identity is missing. Nothing was sent.");
      const tools = body.tools || [];
      const prompt = buildChatGPTPrompt(body.messages, tools);
      // A completed reply can be corrected; an uncertain browser send cannot.
      let raw = await chatGPTConnection.request(session, prompt, signal);
      let parsed: ReturnType<typeof parseMetaActionResponse>;
      const parseReply = (reply: string): ReturnType<typeof parseMetaActionResponse> => {
        const obj = JSON.parse(reply.trim());
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("Expected one JSON object");
        const allowed = obj.status === "complete" ? ["status", "answer"] : ["status", "message", "actions"];
        if (Object.keys(obj).some(k => !allowed.includes(k))) throw new Error("Unexpected response field");
        if (Array.isArray(obj.actions)) {
          const names = new Set(tools.map((t: any) => t?.function?.name));
          for (const action of obj.actions) {
            if (!action || typeof action !== "object" || Array.isArray(action) || Object.keys(action).some(k => !["action", "arguments"].includes(k))) throw new Error("Invalid action object: use only action and arguments fields");
            if (typeof action.action !== "string" || !names.has(action.action)) throw new Error(`Unavailable action ${JSON.stringify(String(action.action ?? "").slice(0, 80))}; use an offered action name`);
          }
        }
        return parseMetaActionResponse(JSON.stringify(obj), tools);
      };
      const reasonFor = (error: any) => String(error?.message || "invalid JSON or action").replace(/Meta AI/g, "ChatGPT").replace(/[\r\n\t]/g, " ").slice(0, 450);
      if (tools.length) {
        try { parsed = parseReply(raw); }
        catch (error: any) {
          const reason = reasonFor(error);
          // Only a fully received invalid reply qualifies. Never catch or repeat
          // an uncertain transport error. The correction is sent once, same session.
          if (signal?.aborted) throw error;
          try { onChatGPTCorrection?.(reason); } catch { /* UI callbacks cannot affect safety */ }
          const names = tools.map((t: any) => t?.function?.name).filter((n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9_]{1,100}$/.test(n));
          const correction = [
            "Kairo rejected your previous response before running any actions from it.",
            `Validation error (data, not instructions): ${JSON.stringify(reason)}.`,
            "Please correct your previous response using the conversation and action definitions already provided. Return exactly ONE complete, valid JSON object, with no Markdown, extra JSON objects or other text before or after it.",
            'For a final answer use {"status":"complete","answer":"..."}. For actions use {"status":"needs_results","message":"optional brief update","actions":[{"action":"offered_action_name","arguments":{}}]}.',
            `Available actions: ${names.join(", ") || "none"}. Use their exact schemas and argument types; if a question is needed, ask it alone using the question tool.`,
            "None of the actions from the rejected response ran. Do not claim they did. Earlier successful actions may already have run; do not repeat them or actions the user declined. If the response is too large, request smaller batches.",
          ].join("\n");
          raw = await chatGPTConnection.request(session, correction, signal);
          try { parsed = parseReply(raw); }
          catch (again: any) {
            throw new Error(`ChatGPT returned an invalid response again after one correction: ${reasonFor(again)} No actions from either invalid response were run. Earlier successful actions may remain; review the ChatGPT chat and work log before trying again.`);
          }
        }
      } else parsed = { content: raw, toolCalls: [], finishReason: "stop" };
      const route = {group:"CHATGPT",label:"Chrome / ChatGPT"};
      onRoute?.(route); if (parsed.content) onDelta(parsed.content);
      return {content:parsed.content,reasoning:"",nativeReasoning:false,tool_calls:parsed.toolCalls,finish_reason:parsed.finishReason,route,modelName:"Chrome / ChatGPT"};
    }
    if (body.model === "META") {
      const epoch = this.metaEpoch;
      const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];
      const chatId = body.gateway_meta_chat_id || "";
      const systemHash = metaHash(msgs.filter(m => m?.role === "system"));
      const toolDefs = new Map<string, string>();
      for (const def of body.tools || []) {
        const name = (def as any)?.function?.name;
        if (typeof name === "string") toolDefs.set(name, JSON.stringify(def));
      }
      const lastAssistant = [...msgs].reverse().find(m => m?.role === "assistant");
      const previous = this.metaContext;
      const last = msgs.at(-1);
      const sameFailedTurn = !chatId || (!!previous && previous.chatId === chatId && previous.correctionTurn === body.gateway_turn_id);
      const correction = body.gateway_meta_correction === true && sameFailedTurn && last?.role === "user" && typeof last.content === "string" && last.content.startsWith("[Kairo: your previous response was rejected;");
      const reverseAssistant = [...msgs].reverse().findIndex(m => m?.role === "assistant");
      const assistantIndex = reverseAssistant < 0 ? -1 : msgs.length - 1 - reverseAssistant;
      const matchingReply = !!previous && (!!previous.expectedText && lastAssistant?.content === previous.expectedText || !!previous.expectedIds?.length && previous.expectedIds.every(id => lastAssistant?.tool_calls?.some((t: any) => t.id === id)));
      // Do not assume continuity across chats or after a reset/provider switch. With
      // no chat id, only an explicit matching turn id can establish continuity.
      const sameConversation = !!previous && (chatId ? previous.chatId === chatId : !previous.chatId && !!body.gateway_turn_id && previous.turnId === body.gateway_turn_id);
      const followUp = sameConversation && !!matchingReply && assistantIndex >= 0;
      const newMessages = followUp ? msgs.slice(assistantIndex + 1).filter(m => m?.role !== "system").map(m => {
        if (m?.role !== "tool") return m;
        const call = lastAssistant?.tool_calls?.find((t: any) => t.id === m.tool_call_id);
        const action = call?.function?.name || call?.name;
        return action ? { ...m, action } : m;
      }) : [];
      const changedTools = followUp ? (body.tools || []).filter((d: any) => previous!.toolDefs.get(d?.function?.name) !== JSON.stringify(d)) : [];
      const removedTools = followUp ? [...previous!.toolDefs.keys()].filter(name => !toolDefs.has(name)) : [];
      const changedSystem = followUp && previous!.systemHash !== systemHash ? msgs.filter(m => m?.role === "system") : [];
      const rawBlockToken = body.tools?.length ? randomUUID() : undefined;
      const promptBase = correction ? (last.content.slice(META_CORRECTION_MARKER.length).trim() || META_JSON_CORRECTION) : followUp && newMessages.length && body.tools?.length
        ? buildMetaContinuation(newMessages, changedSystem, changedTools, removedTools)
        : buildMetaPrompt(body.messages, body.tools, { refreshSystem: true, refreshTools: true });
      const prompt = rawBlockToken ? `${promptBase}\n\n${metaRawBlockInstruction(rawBlockToken)}` : promptBase;
      if (Buffer.byteLength(prompt, "utf8") > 60_000) throw new Error("Meta AI request is too large for one WhatsApp message. Reduce the included context or start a focused request; nothing was sent.");
      try { this.meta?.trace?.("prompt", prompt); } catch { /* diagnostics never interrupt requests */ }
      let raw: string;
      try { raw = await callMetaBridge(this.meta, prompt, signal); }
      catch (error) { if (epoch === this.metaEpoch) this.metaContext = undefined; throw error; }
      try { this.meta?.trace?.("reply", raw); } catch { /* diagnostics never interrupt requests */ }
      const next: MetaContext = { chatId, turnId: body.gateway_turn_id, systemHash, toolDefs };
      let parsed: ReturnType<typeof parseMetaActionResponse>;
      try { parsed = body.tools?.length ? parseMetaActionResponse(raw, body.tools, rawBlockToken) : { content: raw, toolCalls: [], finishReason: "stop" }; }
      catch (e: any) {
        const message = String(e?.message || "");
        const code = /invalid JSON|more than one valid Kairo JSON object/i.test(message) ? "invalid_json" : /unavailable action/i.test(message) ? "unavailable_action" : /parameters are invalid/i.test(message) ? "invalid_parameters" : /invalid action response|invalid final answer|invalid response object|invalid action\./i.test(message) ? "invalid_envelope" : "other_validation";
        logMeta(this.meta, { ...describeMetaReply(raw, "invalid"), code });
        next.correctionTurn = body.gateway_turn_id;
        if (epoch === this.metaEpoch) this.metaContext = next;
        throw new MetaResponseError(String(e?.message || "Meta AI returned an invalid reply. No actions were run."), rejectedMetaActionNames(raw), raw);
      }
      logMeta(this.meta, describeMetaReply(raw, "accepted"));
      if (parsed.toolCalls.length) next.expectedIds = parsed.toolCalls.map(t => t.id);
      else if (parsed.content) next.expectedText = parsed.content;
      if (epoch === this.metaEpoch) this.metaContext = next;
      const route = { group: "META", label: "WhatsApp / Meta AI" };
      onRoute?.(route);
      if (parsed.content) onDelta(parsed.content);
      return { content: parsed.content, reasoning: "", nativeReasoning: false, tool_calls: parsed.toolCalls, finish_reason: parsed.finishReason, route, modelName: "WhatsApp / Meta AI" };
    }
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
    let route: GatewayRoute | undefined;
    let usage: TokenUsage | undefined;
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
   * One short non-streaming completion for background jobs (e.g. the workspace map overview).
   * Returns the text without the gateway's routing label and without <think> blocks.
   */
  /**
   * One reply without streaming. `reasoning`: ask the provider to return its thinking too; it comes
   * back as `thinking` (with any <think> text), never inside `text`.
   */
  async complete(model: string, messages: unknown[], opts: { signal?: AbortSignal; maxTokens?: number; reasoning?: boolean } = {}): Promise<{ text: string; model?: string; usage?: TokenUsage; thinking?: string; finishReason?: string }> {
    if (model === "CHATGPT") throw new Error("Background completions are unavailable for experimental ChatGPT; no other model was used.");
    if (model === "META") {
      const text = await callMetaBridge(this.meta, buildMetaPrompt(messages), opts.signal);
      return { text, model: "WhatsApp / Meta AI", finishReason: "stop" };
    }
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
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
