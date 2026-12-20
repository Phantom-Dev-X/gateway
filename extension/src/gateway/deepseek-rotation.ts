/**
 * DeepSeek account rotation — spread agent turns across every linked Chrome profile.
 *
 * The transport is STATELESS: each turn replays the whole conversation into a fresh
 * session on whichever account serves it (`turn({ stateless: true })`). That is what makes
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

export interface RotationTarget {
  accountId: string;
  /** Label for logs/UI ("Profile 2"). */
  label: string;
  conn: DeepSeekConnection;
}

/** Cooldown applied per failure kind, overridable at runtime. */
export const DEFAULT_COOLDOWNS: Record<Exclude<RotationOutcome, "ok">, number> = {
  // A captcha is usually resolved in the browser; rest the account for a while after.
  captcha: 5 * 60_000,
  // DeepSeek "messages too frequent" — back off, then rejoin the ring.
  rate: 60_000,
  // A rejected token needs re-pairing; keep it out of the ring until a heartbeat revives it.
  auth: 10 * 60_000,
  // Transport/unknown errors: brief rest so the next turn prefers another account.
  error: 30_000,
};

export class DeepSeekRotator {
  /** Index into the current account list, persisted so a reload does not restart at #1. */
  private cursor = 0;
  private cooldowns = new Map<string, { until: number; reason: string }>();
  /** Leased accounts are reserved for the duration of one turn (safe for parallel work). */
  private leases = new Set<string>();
  private lastUsedAt = new Map<string, number>();
  /** Per-account minimum spacing between turns; matches DeepSeekConnection.minIntervalMs. */
  minIntervalMs = 1000;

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
      this.cooldowns.delete(id);
      return;
    }
    const ms = this.cooldownsFor[outcome];
    this.cooldowns.set(id, { until: this.now() + ms, reason: detail || outcome });
    // NOTE: deliberately no `deepseekAccounts.pause()` here. The Chrome bridge heartbeats
    // every few seconds and `upsert()` treats a heartbeat as "healthy again", which would
    // clear a paused flag almost immediately. Cooldown is tracked here instead, where the
    // heartbeat cannot reach it.
  }

  /** Classify a thrown error into a cooldown reason. */
  static classify(err: any): RotationOutcome {
    const code = err instanceof DeepSeekError ? err.code : err?.code;
    const msg = String(err?.message || "");
    if (code === 401 || code === "AUTH" || /login expired|token expired|invalid/i.test(msg)) return "auth";
    if (code === 40303 || /captcha|CHALLENGE_REQUIRED/i.test(msg)) return "captcha";
    if (code === 429 || /frequent|rate/i.test(msg)) return "rate";
    return "error";
  }

  /** Clear a cooldown (e.g. the user re-paired that account). */
  clear(id: string): void { this.cooldowns.delete(id); }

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
  snapshot(): { accountId: string; label: string; paused: boolean; coolingUntil: number; reason: string | null; leased: boolean }[] {
    return this.ring().map(({ id, label }) => {
      const cool = this.cooldowns.get(id);
      return {
        accountId: id,
        label,
        paused: this.isPaused(id),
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
