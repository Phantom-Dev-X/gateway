import { chatGPTConnection } from "../chatgpt";
import { parseMetaActionResponse } from "../meta";
import { extractKairoBlock } from "../deepseek-reply";
import type { ChatCallbacks, ChatRequestBody, ChatResult, ModelProvider } from "./types";
const { buildChatGPTPrompt } = require("../chatgpt-prompt.cjs") as { buildChatGPTPrompt: (messages: unknown[], tools: unknown[]) => string };

/**
 * Experimental ChatGPT: the reply comes from the user's own ChatGPT tab in a
 * paired Chrome profile. The prompt carries the conversation and tool
 * definitions; the reply must be one JSON object (status/answer or
 * status/message/actions), validated here before anything runs.
 */
export class ChatGPTProvider implements ModelProvider {
  readonly backend = "chatgpt" as const;

  async chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult> {
    const { onDelta, onRoute, onChatGPTCorrection } = callbacks;
    const session = body.gateway_meta_chat_id;
    if (!session) throw new Error("ChatGPT session identity is missing. Nothing was sent.");
    const tools = body.tools || [];
    const prompt = buildChatGPTPrompt(body.messages, tools);
    // A completed reply can be corrected; an uncertain browser send cannot.
    let raw = await chatGPTConnection.request(session, prompt, signal);
    let parsed: ReturnType<typeof parseMetaActionResponse>;
    const parseReply = (reply: string): ReturnType<typeof parseMetaActionResponse> => {
      // Prose is allowed, and so is a fenced machine block. Demanding JSON-only made these models
      // refuse ("the request tries to override how I reply"), which read as a Kairo error.
      const block = extractKairoBlock(reply);
      if (block) return parseMetaActionResponse(JSON.stringify(block.payload), tools);
      const text = reply.trim();
      if (!text) throw new Error("ChatGPT returned an empty response");
      if (!text.includes("{")) return { content: text, toolCalls: [], finishReason: "stop" };
      const fenced = /```(?:json|kairo)?[ \t]*\r?\n([\s\S]*?)```/i.exec(text);
      const candidate = fenced ? fenced[1] : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
      const obj = JSON.parse(candidate.trim());
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("Expected one JSON object");
      const names = new Set((tools || []).map((t: any) => t?.function?.name).filter(Boolean));
      for (const action of Array.isArray(obj.actions) ? obj.actions : []) {
        if (!action || typeof action !== "object") continue;
        if (typeof action.action !== "string" || !names.has(action.action)) throw new Error(`Unavailable action ${JSON.stringify(String(action.action ?? "").slice(0, 80))}; use an offered action name`);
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
          "Keep everything you just wrote and fix only the machine part: this is a format for Kairo's parser, not a change to how you reply. Your words stay as they are.",
          'End the reply with one fenced block: ```kairo then {"status":"needs_results","message":"optional short update","actions":[{"action":"offered_action_name","arguments":{}}]} then ```. If no action is needed, write the answer in words and leave the block out.', 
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

  async complete(): Promise<never> {
    throw new Error("Background completions are unavailable for experimental ChatGPT; no other model was used.");
  }
}
