export class GatewayChatError extends Error {
  constructor(message: string, public readonly rateLimited: boolean) { super(message); }
}

/**
 * The reply stream ended before the model said it was finished (the provider dropped the
 * connection or cut the reply short). Carries what arrived so the agent can have the next model
 * carry on from there instead of failing.
 */
export class IncompleteStreamError extends Error {
  /** `reason`: what broke the stream, when known (e.g. "terminated" when the provider closed the connection). */
  constructor(public readonly content: string, public readonly hadToolCalls: boolean, public readonly reason?: string) {
    super("The model's reply stopped before it finished (the provider's connection dropped). Press Continue to let it carry on.");
    this.name = "IncompleteStreamError";
  }
}

/** A provider error that means "your reply called tools that do not exist" (not a dropped connection). */
export const TOOL_REJECTION = /hallucinat|tool call|tool_call|function call/i;
