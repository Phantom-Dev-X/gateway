import type { MetaBridgeConfig } from "../meta";
import type { GatewayMode } from "../../shared/protocol";
import type { GatewayRoute, TokenUsage } from "../types";
import type { ModelBackend } from "../../shared/models";

/**
 * The request body GatewayClient.chatStream receives: OpenAI-shaped, plus Kairo's
 * gateway_* options. Providers read only what they need; the gateway provider
 * forwards the whole body to the local gateway server.
 */
/** An image the user attached, for models that can look at it themselves. */
export interface GatewayImage {
  name: string;
  mime: string;
  bytes: Buffer;
}

export interface ChatRequestBody {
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
  /**
   * Images attached to this request, as raw bytes. Only providers with a real image path read
   * this (Meta AI logged in or anonymous, DeepSeek); every other model gets the gateway's
   * text description instead (see the loop).
   */
  gateway_images?: GatewayImage[];
}

/** Stream callbacks a provider invokes while a reply arrives. */
export interface ChatCallbacks {
  /** Visible content text. */
  onDelta: (text: string) => void;
  /** The model's thinking (native reasoning fields or inline <think> tags). */
  onReasoning?: (text: string) => void;
  /** Which provider/model the request routed to (from the routing label). */
  onRoute?: (route: GatewayRoute) => void;
  /** Called only after a complete ChatGPT reply fails validation, before one correction. */
  onChatGPTCorrection?: (reason: string) => void;
}

/** The fully accumulated assistant message a provider returns. */
export interface ChatResult {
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
}

export interface CompleteResult {
  text: string;
  model?: string;
  usage?: TokenUsage;
  thinking?: string;
  finishReason?: string;
}

/** What every provider needs from the client: the gateway URL and the Meta bridge config. */
export interface ProviderContext {
  /** Read live so GatewayClient.setUrl() takes effect without rebuilding providers. */
  readonly baseUrl: string;
  readonly meta?: MetaBridgeConfig;
}

/**
 * One model backend. To add a model: create a provider class, list its model ids
 * in `models`, and register it in providers/index.ts. To remove one: delete the
 * class and its registry line. Nothing else changes.
 */
export interface ModelProvider {
  /** Backend kind referenced by each model in shared/models.ts. */
  readonly backend: ModelBackend;
  chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult>;
  /**
   * One short non-streaming completion for background jobs. Optional: providers
   * without one fall back to the gateway server's completion (see GatewayClient.complete).
   */
  complete?(model: string, messages: unknown[], opts: { signal?: AbortSignal; maxTokens?: number; reasoning?: boolean }): Promise<CompleteResult>;
  /** Provider-specific lifecycle hooks (currently used by Meta's continuity state). */
  resetMetaContext?(): void;
  logMetaToolError?(rejected: boolean, name: string, output: string): void;
}
