import type { GatewayRoute, TokenUsage } from "./types";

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
