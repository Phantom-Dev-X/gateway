/**
 * The models shown in Kairo's model picker, in display order.
 *
 * `id` is the model group the local gateway routes on (it picks the actual provider/model).
 * Add or remove a model by editing one entry in `MODELS`; `GatewayModel` is derived below.
 */
export type ModelBackend = "gateway" | "meta" | "meta_anon" | "meta_login" | "deepseek" | "chatgpt";

export interface ModelInfo {
  id: string;
  /** Provider implementation selected by the gateway provider registry. */
  backend: ModelBackend;
  label: string;
  /** Two-letter badge shown in the picker. */
  sigil: string;
  blurb: string;
}

export const MODELS = [
  { id: "CHATGPT", backend: "chatgpt", label: "ChatGPT (experimental)", sigil: "CG", blurb: "Your selected Chrome tab · sends context to ChatGPT" },
  { id: "META", backend: "meta", label: "Meta AI (experimental)", sigil: "WA", blurb: "WhatsApp via Studio Bot · sends context to Meta" },
  { id: "DEEPSEEK", backend: "deepseek", label: "DeepSeek (experimental)", sigil: "DS", blurb: "DeepSeek web · your account · DeepThink toggle" },
  { id: "META_ANON", backend: "meta_anon", label: "Meta AI anonymous (experimental)", sigil: "MA", blurb: "meta.ai anonymously · no Chrome, no account · no streaming" },
  { id: "META_THINK", backend: "meta_login", label: "Meta AI Thinking (experimental)", sigil: "MT", blurb: "meta.ai with your login · Thinking mode · needs cookies" },
  { id: "OPUS", backend: "gateway", label: "Optus", sigil: "OP", blurb: "Fast analysis & coordination" },
  { id: "SONNET", backend: "gateway", label: "Sonnet", sigil: "SN", blurb: "Reasoning & implementation" },
  { id: "HAIKU", backend: "gateway", label: "Haiku", sigil: "HK", blurb: "Focused tasks & verification" },
] as const satisfies readonly ModelInfo[];

export type GatewayModel = (typeof MODELS)[number]["id"];
export const DEFAULT_MODEL: GatewayModel = "OPUS";

export function isGatewayModel(value: unknown): value is GatewayModel {
  return MODELS.some((m) => m.id === value);
}

export function modelLabel(id: string | undefined): string {
  return MODELS.find((m) => m.id === id)?.label ?? String(id ?? "");
}
