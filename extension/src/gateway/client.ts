import type { MetaBridgeConfig } from "./meta";
import { GatewayChatError, IncompleteStreamError } from "./errors";
import { parseGatewayRoute, readUsage } from "./usage";
import type { GatewayRoute, TokenUsage } from "./types";
import { ProviderRegistry } from "./providers";
import type { ChatRequestBody, ChatResult, CompleteResult } from "./providers/types";
import type { GatewayMode, GatewayState, StageWorkers } from "../shared/protocol";

// Preserve the original import surface while the implementation lives in focused modules.
export { GatewayChatError, IncompleteStreamError } from "./errors";
export { parseGatewayRoute, readUsage } from "./usage";
export type { GatewayRoute, TokenUsage } from "./types";

export class GatewayClient {
  private readonly providers: ProviderRegistry;
  constructor(private baseUrl: string, private readonly meta?: MetaBridgeConfig) {
    const client = this;
    this.providers = new ProviderRegistry({ get baseUrl() { return client.url; }, meta });
  }

  /** The chat was deleted: drop its Meta conversations (each keeps a socket and a client). */
  forgetChat(chatId: string) {
    for (const p of [this.providers.meta, this.providers.meta_anon, this.providers.meta_login]) {
      try { (p as any).forgetChat?.(chatId); } catch { /* nothing to forget */ }
    }
  }

  resetMetaContext() {
    this.providers.meta.resetMetaContext();
    // Anonymous Meta chats are per Kairo chat and hold an open socket each: drop them with the
    // rest of Meta's continuity state so closing a chat cannot leave a socket behind.
    this.providers.meta_anon.resetMetaContext();
    this.providers.meta_login.resetMetaContext();
  }
  logMetaToolError(rejected: boolean, name: string, output: string) { this.providers.meta.logMetaToolError(rejected, name, output); }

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

  /** Keep the picture itself, without describing it: the model that received it could already see
   *  it, but a later turn or another model must still be able to reach the file. */
  async storeImage(dataUrl: string, filename: string, signal?: AbortSignal): Promise<{ imageId: string; cached: boolean }> {
    const res = await fetch(`${this.baseUrl}/api/images/store`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dataUrl, filename }),
      signal: signal || AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Gateway could not keep the image (${res.status}).`);
    const body = await res.json();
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
    let data: any = null;
    try {
      try {
        res = await fetch(`${this.baseUrl}/api/supabase${path}`, {
          method, signal, headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        if (opts.signal?.aborted) throw new Error("Stopped.");
        if (timedOut) throw new Error("Supabase did not answer in time (the gateway waited too long).");
        throw new Error(`Could not reach the gateway at ${this.baseUrl}. Is it running (npm start)?`);
      }
      // The timer covers the BODY as well: it used to be cleared as soon as the headers arrived, so a
      // response that stalled half way (a big result, a gateway killed mid-write) hung the turn with
      // no message at all.
      data = await res.json().catch(() => {
        if (timedOut) throw new Error("Supabase did not finish answering in time (the gateway waited too long).");
        if (opts.signal?.aborted) throw new Error("Stopped.");
        return null; // not JSON: the status checks below decide what to report
      });
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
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

  /** Route streaming and completion requests through the registered provider for the selected model. */
  async chatStream(body: ChatRequestBody, onDelta: (text: string) => void, signal?: AbortSignal, onReasoning?: (text: string) => void, onRoute?: (route: GatewayRoute) => void, onChatGPTCorrection?: (reason: string) => void): Promise<ChatResult> {
    // Keep forwarding non-picker model ids for compatibility with gateway-level test and custom callers.
    const provider = this.providers.get(body.model) || this.providers.gateway;
    return provider.chat(body, { onDelta, onReasoning, onRoute, onChatGPTCorrection }, signal);
  }

  /** One short completion for a background job. */
  async complete(model: string, messages: unknown[], opts: { signal?: AbortSignal; maxTokens?: number; reasoning?: boolean } = {}): Promise<CompleteResult> {
    const provider = this.providers.get(model) || this.providers.gateway;
    if (provider.complete) return provider.complete(model, messages, opts);
    // Preserve the gateway fallback for providers such as DeepSeek that use the web account only for chat turns.
    return this.providers.gateway.complete(model, messages, opts);
  }

  async completeTurn(turnId: string): Promise<void> {
    try {
      await fetch(`${this.baseUrl}/api/turns/${encodeURIComponent(turnId)}/complete`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000),
      });
    } catch { /* The gateway also expires abandoned turn state automatically. */ }
  }
}
