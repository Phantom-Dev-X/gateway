import { deepseekConnection } from "../deepseek";
import { parseDeepSeekActionReply } from "../deepseek-workers";
import type { ChatCallbacks, ChatRequestBody, ChatResult, ModelProvider } from "./types";

/**
 * Experimental DeepSeek: the reply comes from the user's own DeepSeek web
 * account (DeepThink toggle per chat). Like ChatGPT, the reply must be one
 * JSON object (status/answer or status/message/actions), validated here
 * before anything runs.
 */
export class DeepSeekProvider implements ModelProvider {
  readonly backend = "deepseek" as const;

  async chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult> {
    const { onDelta, onReasoning, onRoute, onChatGPTCorrection } = callbacks;
    const chatId = body.gateway_meta_chat_id || "";
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const thinking = deepseekConnection.thinkingFor(chatId);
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
    };
  }
}
