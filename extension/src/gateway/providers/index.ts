import { MODELS } from "../../shared/models";
import type { ProviderContext, ModelProvider } from "./types";
import { GatewayProvider } from "./gateway-provider";
import { ChatGPTProvider } from "./chatgpt-provider";
import { DeepSeekProvider } from "./deepseek-provider";
import { MetaProvider } from "./meta-provider";
import { MetaAnonProvider } from "./meta-anon-provider";
import { MetaLoginProvider } from "./meta-login-provider";

export type { ChatCallbacks, ChatRequestBody, ChatResult, CompleteResult, ModelProvider } from "./types";

/**
 * The registry owns provider instances and maps every model id from MODELS to
 * exactly one provider using its declared backend. Model ids and backend metadata
 * stay together in the shared list rather than being repeated in dispatch code.
 */
export class ProviderRegistry {
  private readonly byModel = new Map<string, ModelProvider>();
  readonly gateway: GatewayProvider;
  readonly meta: MetaProvider;
  readonly meta_anon: MetaAnonProvider;
  readonly meta_login: MetaLoginProvider;

  constructor(context: ProviderContext) {
    this.gateway = new GatewayProvider(context);
    this.meta = new MetaProvider(context);
    const chatgpt = new ChatGPTProvider();
    const deepseek = new DeepSeekProvider();
    this.meta_anon = new MetaAnonProvider();
    this.meta_login = new MetaLoginProvider();
    const byBackend: Record<ModelProvider["backend"], ModelProvider> = {
      gateway: this.gateway,
      meta: this.meta,
      deepseek,
      chatgpt,
      meta_anon: this.meta_anon,
      meta_login: this.meta_login,
    };
    for (const model of MODELS) this.byModel.set(model.id, byBackend[model.backend]);
  }

  get(model: string): ModelProvider | undefined { return this.byModel.get(model); }
}
