import type { ModelUsage, ToWebview, TurnUsage, UsageTotals } from "../shared/protocol";

/**
 * Token accounting for the chat header (Roo-style): input/output, cache reads/writes, cost when it
 * is known, and how full the context window is. Cost comes from the provider's usage report
 * (OpenRouter) or from prices you configure (`kairo.usage.prices`); otherwise it stays unknown.
 */

export type UsageMsg = Extract<ToWebview, { type: "usage" }>;
/** USD per million tokens. */
export interface Price { input: number; output: number; cacheRead?: number; cacheWrite?: number }

export const emptyTurnUsage = (): TurnUsage => ({ prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0, requests: 0 });

/** The configured price whose key is the longest case-insensitive substring of the model name. */
export function priceFor(model: string | undefined, prices: Record<string, Price>): Price | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  let best: [string, Price] | undefined;
  for (const [k, p] of Object.entries(prices || {})) {
    const key = k.trim().toLowerCase();
    if (!key || !m.includes(key) || !p || typeof p !== "object") continue;
    if (!Number.isFinite(Number(p.input)) || !Number.isFinite(Number(p.output))) continue;
    if (!best || key.length > best[0].length) best = [key, p];
  }
  return best?.[1];
}

export function costOf(u: { prompt: number; completion: number; cacheRead?: number; cacheWrite?: number }, p: Price): number {
  const cacheRead = u.cacheRead || 0, cacheWrite = u.cacheWrite || 0;
  const uncached = Math.max(0, u.prompt - cacheRead - cacheWrite);
  const usd = uncached * Number(p.input) + cacheRead * Number(p.cacheRead ?? p.input) + cacheWrite * Number(p.cacheWrite ?? p.input) + u.completion * Number(p.output);
  return usd / 1e6;
}

/** Fill in the cost from configured prices when the provider did not report one. */
export function priceUsage(msg: UsageMsg, prices: Record<string, Price>): UsageMsg {
  if (msg.cost !== undefined || msg.estimated) return msg;
  const p = priceFor(msg.model, prices);
  return p ? { ...msg, cost: costOf(msg, p), costSource: "price" } : msg;
}

/** Add one model call to the chat totals. */
export function addToChat(u: UsageTotals, msg: UsageMsg): UsageTotals {
  u.prompt += msg.prompt; u.completion += msg.completion; u.total += msg.total; u.requests++;
  if (msg.estimated) u.estimated += msg.total;
  if (msg.cacheRead) u.cacheRead = (u.cacheRead || 0) + msg.cacheRead;
  if (msg.cacheWrite) u.cacheWrite = (u.cacheWrite || 0) + msg.cacheWrite;
  if (msg.cost !== undefined) { u.cost = (u.cost || 0) + msg.cost; u.costCalls = (u.costCalls || 0) + 1; }
  u.lastPrompt = msg.prompt;
  if (msg.contextWindow) u.contextWindow = msg.contextWindow;
  if (msg.model) u.lastModel = msg.model;
  const key = msg.model || msg.group || "unknown";
  const by = (u.byModel ||= {});
  const m: ModelUsage = (by[key] ||= { prompt: 0, completion: 0, requests: 0 });
  m.prompt += msg.prompt; m.completion += msg.completion; m.requests++;
  if (msg.cost !== undefined) m.cost = (m.cost || 0) + msg.cost;
  // Keep the per-model table small: fold the rarest entries together.
  const keys = Object.keys(by);
  if (keys.length > 12) {
    const rare = keys.sort((a, b) => by[a].requests - by[b].requests)[0];
    const other = (by["other models"] ||= { prompt: 0, completion: 0, requests: 0 });
    if (rare !== "other models") {
      other.prompt += by[rare].prompt; other.completion += by[rare].completion; other.requests += by[rare].requests;
      if (by[rare].cost !== undefined) other.cost = (other.cost || 0) + by[rare].cost!;
      delete by[rare];
    }
  }
  return u;
}

/** Add one model call to the open request's totals. */
export function addToTurn(t: TurnUsage, msg: UsageMsg): TurnUsage {
  t.prompt += msg.prompt; t.completion += msg.completion; t.requests++;
  t.cacheRead += msg.cacheRead || 0; t.cacheWrite += msg.cacheWrite || 0;
  if (msg.cost !== undefined) t.cost = (t.cost || 0) + msg.cost;
  if (msg.estimated) t.estimated = true;
  return t;
}
