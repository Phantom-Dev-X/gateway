/** Where the gateway sent a request: model group plus a readable "Provider / model" label. */
export interface GatewayRoute { group: string; label: string }
/** Tokens of one response. Cache counts and cost only when the provider reports them. */
export interface TokenUsage { prompt: number; completion: number; total: number; cacheRead?: number; cacheWrite?: number; cost?: number }
