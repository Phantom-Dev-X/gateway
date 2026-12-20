import { createHash, randomUUID } from "crypto";
import { buildMetaPrompt, buildMetaContinuation, callMetaBridge, parseMetaActionResponse, MetaBridgeConfig, MetaResponseError, META_JSON_CORRECTION, META_CORRECTION_MARKER, metaRawBlockInstruction, rejectedMetaActionNames, describeMetaReply, logMeta } from "../meta";
import type { ChatCallbacks, ChatRequestBody, ChatResult, CompleteResult, ModelProvider, ProviderContext } from "./types";

type MetaContext = { chatId: string; turnId?: string; systemHash: string; toolDefs: Map<string, string>; expectedIds?: string[]; expectedText?: string; correctionTurn?: string };
const metaHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Experimental Meta AI bridge provider. Continuity and correction state lives here, not in the dispatcher. */
export class MetaProvider implements ModelProvider {
  readonly backend = "meta" as const;
  private metaContext?: MetaContext;
  private metaEpoch = 0;
  constructor(private readonly ctx: ProviderContext) {}
  resetMetaContext() { this.metaEpoch++; this.metaContext = undefined; }
  logMetaToolError(rejected: boolean, name: string, output: string) {
    const tool = ["read_file", "write_file", "edit_file", "list_files", "run_command", "get_problems"].includes(name) ? name : "other";
    const code = rejected ? "user_rejected" : /ENOENT|no such file|file not found|does not exist/i.test(output) ? "not_found" : /EACCES|EPERM|permission denied/i.test(output) ? "permission_error" : /unsaved|dirty|conflict|changed since|SHA-256 mismatch/i.test(output) ? "editor_conflict" : "tool_failed";
    logMeta(this.ctx.meta, { event: "tool_error", outcome: rejected ? "rejected" : "error", code, tool });
  }
  async chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult> {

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
      try { this.ctx.meta?.trace?.("prompt", prompt); } catch { /* diagnostics never interrupt requests */ }
      let raw: string;
      try { raw = await callMetaBridge(this.ctx.meta, prompt, signal); }
      catch (error) { if (epoch === this.metaEpoch) this.metaContext = undefined; throw error; }
      try { this.ctx.meta?.trace?.("reply", raw); } catch { /* diagnostics never interrupt requests */ }
      const next: MetaContext = { chatId, turnId: body.gateway_turn_id, systemHash, toolDefs };
      let parsed: ReturnType<typeof parseMetaActionResponse>;
      try { parsed = body.tools?.length ? parseMetaActionResponse(raw, body.tools, rawBlockToken) : { content: raw, toolCalls: [], finishReason: "stop" }; }
      catch (e: any) {
        const message = String(e?.message || "");
        const code = /invalid JSON|more than one valid Kairo JSON object/i.test(message) ? "invalid_json" : /unavailable action/i.test(message) ? "unavailable_action" : /parameters are invalid/i.test(message) ? "invalid_parameters" : /invalid action response|invalid final answer|invalid response object|invalid action\./i.test(message) ? "invalid_envelope" : "other_validation";
        logMeta(this.ctx.meta, { ...describeMetaReply(raw, "invalid"), code });
        next.correctionTurn = body.gateway_turn_id;
        if (epoch === this.metaEpoch) this.metaContext = next;
        throw new MetaResponseError(String(e?.message || "Meta AI returned an invalid reply. No actions were run."), rejectedMetaActionNames(raw), raw);
      }
      logMeta(this.ctx.meta, describeMetaReply(raw, "accepted"));
      if (parsed.toolCalls.length) next.expectedIds = parsed.toolCalls.map(t => t.id);
      else if (parsed.content) next.expectedText = parsed.content;
      if (epoch === this.metaEpoch) this.metaContext = next;
      const route = { group: "META", label: "WhatsApp / Meta AI" };
      callbacks.onRoute?.(route);
      if (parsed.content) callbacks.onDelta(parsed.content);
      return { content: parsed.content, reasoning: "", nativeReasoning: false, tool_calls: parsed.toolCalls, finish_reason: parsed.finishReason, route, modelName: "WhatsApp / Meta AI" };

  }
  async complete(_model: string, messages: unknown[], opts: { signal?: AbortSignal } = {}): Promise<CompleteResult> {
    const text = await callMetaBridge(this.ctx.meta, buildMetaPrompt(messages), opts.signal);
    return { text, model: "WhatsApp / Meta AI", finishReason: "stop" };
  }
}
