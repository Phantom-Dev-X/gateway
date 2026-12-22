/**
 * DeepSeek account rotation — spread agent turns across every linked Chrome profile.
 *
 * The transport is STATELESS: each turn replays the whole conversation into a fresh
 * session on whichever account serves it. That is what makes
 * rotation possible at all — DeepSeek sessions belong to the account that created them, so
 * a chat can only move to another profile if it carries its own history with it.
 *
 * Why rotate: an agent loops read → write → read in quick succession from one account,
 * which DeepSeek reads as message automation and punishes by invalidating the token.
 * Spreading consecutive turns over different accounts keeps each one's message rate low
 * and its token healthy.
 *
 * Scheduling rules (deliberately NOT blind round-robin):
 *   - ring order: profile 1 → 2 → 3 → 4 → 5 → 1 …
 *   - an account is eligible only if it is not paused, not leased, not cooling down, and
 *     its own min-interval has elapsed
 *   - if nothing is eligible we never fall back to hammering one account; the caller waits
 *     until `earliestReadyAt()` instead
 */

import { DeepSeekConnection, DeepSeekError } from "./deepseek";
import { deepseekAccounts } from "./deepseek-accounts";

export type RotationOutcome = "ok" | "captcha" | "rate" | "auth" | "error";

/**
 * A profile that cannot recover on its own and needs the user:
 * - `captcha`: DeepSeek is showing a challenge in that Chrome profile
 * - `token`  : the session token was invalidated; the profile must be re-linked
 * Blocked profiles leave the ring entirely until the user taps "Solved" / adds a token.
 */
export type BlockKind = "captcha" | "token";

export interface RotationTarget {
  accountId: string;
  /** Label for logs/UI ("Profile 2"). */
  label: string;
  conn: DeepSeekConnection;
}

/**
 * How long EVERY profile rests after serving one turn. This is the deliberate cool-down
 * that keeps an agent's read/write/read rhythm off any single account.
 */
export const DEFAULT_REST_MS = 60_000;

/** Cooldown applied per failure kind, overridable at runtime. */
export const DEFAULT_COOLDOWNS: Record<Exclude<RotationOutcome, "ok">, number> = {
  // A captcha is usually resolved in the browser; rest the account for a while after.
  captcha: 5 * 60_000,
  // DeepSeek "messages too frequent" — back off, then rejoin the ring.
  rate: 60_000,
  // A rejected token needs re-pairing; keep it out of the ring until a heartbeat revives it.
  auth: 10 * 60_000,
  // Transport/unknown errors: same rest as a normal turn.
  error: 60_000,
};

export class DeepSeekRotator {
  /** Index into the current account list, persisted so a reload does not restart at #1. */
  private cursor = 0;
  private cooldowns = new Map<string, { until: number; reason: string }>();
  /** Leased accounts are reserved for the duration of one turn (safe for parallel work). */
  private leases = new Set<string>();
  /** Profiles parked until the user acts (captcha to solve / token to paste). */
  private blocked = new Map<string, BlockKind>();
  /** UI subscribers; fired on any state change so the panel stays live. */
  private listeners = new Set<() => void>();
  /** Set while a turn is queued waiting for a cool-down to finish. */
  queue: { since: number; until: number } | null = null;
  private lastUsedAt = new Map<string, number>();
  /** Per-account minimum spacing between turns; matches DeepSeekConnection.minIntervalMs. */
  minIntervalMs = 1000;

  /** Cool-down a profile takes after serving one successful turn (default: one minute). */
  restMs = DEFAULT_REST_MS;

  cooldownsFor = { ...DEFAULT_COOLDOWNS };

  private now(): number { return Date.now(); }

  /** Ring order, straight from the pool (stable insertion order). */
  private ring(): { id: string; label: string }[] {
    try {
      return deepseekAccounts.list().map((a) => ({ id: a.id, label: a.label }));
    } catch {
      return [];
    }
  }

  private isPaused(id: string): boolean {
    try { return !!deepseekAccounts.get(id)?.paused; } catch { return false; }
  }

  /** Is this account usable for a turn starting now? */
  eligible(id: string): boolean {
    if (this.blocked.has(id)) return false;
    if (this.leases.has(id) || this.isPaused(id)) return false;
    const cool = this.cooldowns.get(id);
    if (cool && this.now() < cool.until) return false;
    const last = this.lastUsedAt.get(id) || 0;
    return this.now() - last >= this.minIntervalMs;
  }

  /**
   * The next account in ring order that can serve a turn right now, or null if every
   * account is paused / leased / cooling. Never returns a hot account.
   */
  pick(exclude?: ReadonlySet<string>): RotationTarget | null {
    const ring = this.ring();
    if (!ring.length) return null;
    for (let step = 0; step < ring.length; step++) {
      const idx = (this.cursor + step) % ring.length;
      const { id, label } = ring[idx];
      if (exclude && exclude.has(id)) continue;
      if (!this.eligible(id)) continue;
      this.cursor = (idx + 1) % ring.length;
      return { accountId: id, label, conn: this.connFor(id) };
    }
    return null;
  }

  /** The connection for an account, created on demand by the pool. */
  connFor(id: string): DeepSeekConnection {
    return deepseekAccounts.conn(id);
  }

  /** Take a short lease so a concurrent turn cannot grab the same account. */
  lease(id: string): void { this.leases.add(id); }
  release(id: string): void { this.leases.delete(id); }

  /** Record what a turn did, applying cooldowns so the next turn prefers another account. */
  report(id: string, outcome: RotationOutcome, detail?: string): void {
    this.lastUsedAt.set(id, this.now());
    if (outcome === "ok") {
      // A successful turn puts the profile to bed for restMs so the next turn prefers
      // a different account. This is the cool-down, not a punishment.
      this.cooldowns.set(id, { until: this.now() + this.restMs, reason: "resting" });
      this.emit();
      return;
    }
    // A captcha or a rejected token needs the user, so the profile leaves the ring
    // rather than quietly rejoining after a timer.
    if (outcome === "captcha") this.block(id, "captcha");
    if (outcome === "auth") this.block(id, "token");
    const ms = this.cooldownsFor[outcome];
    this.cooldowns.set(id, { until: this.now() + ms, reason: detail || outcome });
    this.emit();
    // NOTE: deliberately no `deepseekAccounts.pause()` here. The Chrome bridge heartbeats
    // every few seconds and `upsert()` treats a heartbeat as "healthy again", which would
    // clear a paused flag almost immediately. Cooldown is tracked here instead, where the
    // heartbeat cannot reach it.
  }

  /** Classify a thrown error into a cooldown reason. */
  static classify(err: any): RotationOutcome {
    const code = err instanceof DeepSeekError ? err.code : err?.code;
    const msg = String(err?.message || "");
    // A picture DeepSeek would not take is not a dead login: reading "invalid" in "INVALID_POW" or
    // "invalid file type" as an auth failure parked a healthy profile for ten minutes.
    if (code === "IMAGE_UPLOAD" || code === "POW" || /\bINVALID_POW\b/i.test(msg)) return "error";
    if (code === 401 || code === "AUTH"
      || /login expired|token expired|session expired|not logged in|unauthori[sz]ed|invalid (token|session|cookie|credentials|login)/i.test(msg)) return "auth";
    // Only a challenge DeepSeek actually announced is a captcha. An empty stream is not: it used to
    // be worded "usually a captcha", matched this test, and parked healthy profiles as captcha —
    // the panel then showed "Captcha in this profile" for profiles that had none.
    if (code === 40303 || /CHALLENGE_REQUIRED|challenge[_ ]required|asked for a captcha/i.test(msg)) return "captcha";
    if (code === "EMPTY_STREAM") return "rate";
    if (code === 429 || /frequent|rate/i.test(msg)) return "rate";
    return "error";
  }

  /** Clear a cooldown (e.g. the user re-paired that account). */
  clear(id: string): void { this.cooldowns.delete(id); }

  /** Park a profile until the user fixes it (captcha solved / token re-linked). */
  block(id: string, kind: BlockKind): void {
    if (!id) return;
    this.blocked.set(id, kind);
    // Persist it: a parked profile must still be parked after a reload or a reinstall.
    try { deepseekAccounts.setBlocked(id, kind); } catch { /* */ }
    this.emit();
  }

  /** Put back the parked state saved in the account pool (called once at activation). */
  restoreBlocks(entries: [string, BlockKind][]): void {
    for (const [id, kind] of entries) if (id && (kind === "captcha" || kind === "token")) this.blocked.set(id, kind);
    if (entries.length) this.emit();
  }

  /** Why is this profile parked? null = it is not. */
  blockKind(id: string): BlockKind | null { return this.blocked.get(id) || null; }

  /**
   * The user pressed "Solved" (captcha) or added a fresh token. The profile rejoins the
   * queue immediately: both the block and any leftover cool-down are cleared.
   */
  unblock(id: string): void {
    if (!id) return;
    this.blocked.delete(id);
    this.cooldowns.delete(id);
    this.lastUsedAt.delete(id);
    try { deepseekAccounts.setBlocked(id, null); } catch { /* */ }
    this.emit();
  }

  /** Subscribe to state changes (UI). Returns an unsubscribe function. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(): void {
    for (const fn of [...this.listeners]) { try { fn(); } catch { /* a UI error must never break routing */ } }
  }

  /** Is any account usable right now? Never advances the ring (unlike pick()). */
  hasAvailable(exclude?: ReadonlySet<string>): boolean {
    return this.ring().some(({ id }) => !(exclude && exclude.has(id)) && this.eligible(id));
  }

  /** ms until the soonest account could serve a turn (0 = now, Infinity = none linked). */
  nextReadyIn(): number {
    let best = Number.POSITIVE_INFINITY;
    for (const { id } of this.ring()) {
      const cool = this.cooldowns.get(id);
      const spacing = (this.lastUsedAt.get(id) || 0) + this.minIntervalMs;
      const ready = Math.max(cool ? cool.until : 0, spacing);
      // A parked, paused or leased account cannot be counted on: skip it entirely.
      if (this.blocked.has(id) || this.isPaused(id) || this.leases.has(id)) continue;
      const wait = Math.max(0, ready - this.now());
      if (wait < best) best = wait;
    }
    return best;
  }

  /**
   * QUEUE for a turn. Resolves as soon as any account is usable, waiting out the cool-down
   * instead of failing: "all five profiles are resting, acc 1 frees up in 38s" is a wait,
   * not an error. Honours the Stop button and gives up after `maxWaitMs`.
   */
  async waitForSlot(signal?: AbortSignal, maxWaitMs = 10 * 60_000): Promise<void> {
    const abortError = () => { const e: any = new Error("The request was stopped."); e.name = "AbortError"; return e; };
    if (signal?.aborted) throw abortError();
    const deadline = this.now() + maxWaitMs;
    // First come, first served. The loop below only re-checks a shared timer, so without this
    // ticket two waiting turns could be woken in either order.
    const ticket = ++this.ticketSeq;
    this.waiters.add(ticket);
    try {
      await this.waitLoop(ticket, signal, deadline);
    } finally {
      this.waiters.delete(ticket);
    }
  }

  private async waitLoop(ticket: number, signal: AbortSignal | undefined, deadline: number): Promise<void> {
    const abortError = () => { const e: any = new Error("The request was stopped."); e.name = "AbortError"; return e; };
    for (;;) {
      if (signal?.aborted) throw abortError();
      if (this.hasAvailable() && Math.min(...this.waiters) === ticket) { this.clearQueue(); return; }
      if (!this.ring().length) { this.clearQueue(); throw new Error("No DeepSeek account is linked yet. Link a Chrome profile first."); }
      // Every profile parked by a captcha/invalid token: waiting will not help.
      const usable = this.ring().filter(({ id }) => !this.blocked.has(id));
      if (!usable.length) {
        this.clearQueue();
        const kinds = [...new Set([...this.blocked.values()])];
        throw new Error(
          kinds.includes("token")
            ? "Every DeepSeek profile has been parked: a session token was invalidated. Open that Chrome profile, log in again, paste the token into the profile panel, then tap Add."
            : "Every DeepSeek profile has been parked by a captcha. Open each Chrome profile, solve the captcha, then tap Solved in the profile panel."
        );
      }
      if (!this.queue) { this.queue = { since: this.now(), until: this.now() + this.nextReadyIn() }; this.emit(); }
      const wait = Math.min(this.nextReadyIn(), Math.max(0, deadline - this.now()));
      if (!Number.isFinite(wait) || this.now() + wait > deadline) {
        throw new Error(
          "Every linked DeepSeek account is paused or resting for too long (a captcha or a rejected login needs attention). " +
          "Solve the captcha / re-link the profile, then press Continue."
        );
      }
      this.queue = { since: this.queue?.since ?? this.now(), until: this.now() + wait };
      this.emit();
      await this.sleep(Math.max(50, wait), signal);
    }
  }

  /** Tickets of turns waiting for a slot; the lowest one is served first. */
  private waiters = new Set<number>();
  private ticketSeq = 0;

  private clearQueue(): void {
    if (!this.queue) return;
    this.queue = null;
    this.emit();
  }

  /** Abortable sleep, so Stop cancels a queued turn immediately. */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { cleanup(); resolve(); }, ms);
      const onAbort = () => { cleanup(); const e: any = new Error("The request was stopped."); e.name = "AbortError"; reject(e); };
      const cleanup = () => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** When will the earliest cooling account be usable again? 0 = right now. */
  earliestReadyAt(): number {
    const ring = this.ring();
    let best = 0;
    for (const { id } of ring) {
      if (this.leases.has(id)) continue;
      const cool = this.cooldowns.get(id);
      const until = cool ? cool.until : 0;
      if (!until) return 0;
      if (!best || until < best) best = until;
    }
    return best;
  }

  /** Diagnostic snapshot for the dashboard/log. */
  snapshot(): { accountId: string; label: string; paused: boolean; blocked: BlockKind | null; coolingUntil: number; reason: string | null; leased: boolean }[] {
    return this.ring().map(({ id, label }) => {
      const cool = this.cooldowns.get(id);
      return {
        accountId: id,
        label,
        paused: this.isPaused(id),
        blocked: this.blocked.get(id) || null,
        coolingUntil: cool && cool.until > this.now() ? cool.until : 0,
        reason: cool ? cool.reason : null,
        leased: this.leases.has(id),
      };
    });
  }

  /** Clear the ring position, cooldowns and leases (accounts were unlinked or re-paired). */
  reset(): void {
    this.cursor = 0;
    this.cooldowns.clear();
    this.leases.clear();
    this.lastUsedAt.clear();
    this.blocked.clear();
    this.queue = null;
    this.emit();
  }

  /** Persisted cursor, so rotation resumes where it left off. */
  restore(saved: { cursor?: number } | undefined): void {
    const c = Number(saved?.cursor);
    if (Number.isFinite(c) && c >= 0) this.cursor = Math.floor(c);
  }
  export(): { cursor: number } { return { cursor: this.cursor }; }
}

/** Shared rotator instance (the extension keeps one). */
export const deepseekRotator = new DeepSeekRotator();
