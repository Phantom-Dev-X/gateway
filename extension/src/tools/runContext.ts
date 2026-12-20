import { AsyncLocalStorage } from "async_hooks";

/**
 * Which chat a tool call belongs to. Several chats can run at once (Teach chats, plan drafting,
 * one chat that changes files), so tools that depend on "the current chat" read it from here
 * instead of from a single global.
 */
export interface RunContext {
  chatId: string;
  /** SHA-256 of each file as THIS chat last saw it (read or wrote). */
  seen: Map<string, string>;
  /**
   * Worker sandbox root (Batch 5): when set, file tools read/write and commands run
   * inside this mirrored copy of the project, so worker changes never touch the real
   * files until the manager accepts them.
   */
  sandboxRoot?: string;
}

const als = new AsyncLocalStorage<RunContext>();
/** Every chat's seen-map, so a change made outside any chat (a restore) can be forgotten everywhere. */
const scopes = new Set<Map<string, string>>();

export function runWithContext<T>(ctx: RunContext, fn: () => T): T { return als.run(ctx, fn); }
export function currentRunContext(): RunContext | undefined { return als.getStore(); }

export function newSeenScope(): Map<string, string> { const m = new Map<string, string>(); scopes.add(m); return m; }
export function dropSeenScope(m: Map<string, string>): void { scopes.delete(m); m.clear(); }
export function allSeenScopes(): Iterable<Map<string, string>> { return scopes; }
