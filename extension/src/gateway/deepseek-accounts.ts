/**
 * DeepSeek account registry.
 *
 * One Chrome profile = one DeepSeek login. Every bridge heartbeat lands here through
 * `upsert`, so accounts are collected automatically from all open profiles. Each account
 * gets its own DeepSeekConnection so sessions, pacing and captcha state never mix.
 *
 * NOTE: the boss/worker delegation layer that used to sit on top of this registry has
 * been removed. This file keeps only neutral primitives - register, list, pause/resume,
 * keep one connection per account, pick a healthy one - so a new orchestration design
 * can be built on top without inheriting the old roles.
 *
 * The registry is site-agnostic on purpose: future sites (Qwen, GLM, Gemini...) slot in
 * as accounts with a different `site`.
 */
import { DeepSeekConnection, DeepSeekLogin, DeepSeekLogger, deepSeekAccountId } from "./deepseek";
export { deepSeekAccountId } from "./deepseek";

export interface DeepSeekAccountInfo {
  id: string;
  site: string;
  label: string;
  /** Chrome profile directory name ("Default", "Profile 3", ...) — which profile owns this account. */
  profilePath?: string;
  /** The device id of the Chrome profile that owns this account — survives token rotation. */
  deviceId?: string;
  paused: boolean;
  pausedReason: string | null;
  /**
   * Why the profile is parked until the user acts. Kept in the pool, not only in memory: a reload
   * used to wipe it, so every account looked healthy again until the next turn failed on it.
   */
  blocked?: "captcha" | "token" | null;
  lastUsedAt: number;
}

const POOL_KEY = "kairo.deepseek.pool";

type Store = { get<T>(key: string, dflt: T): T; update(key: string, value: unknown): Thenable<unknown> | Promise<unknown> };

export class DeepSeekAccountPool {
  private meta = new Map<string, DeepSeekAccountInfo>();
  private conns = new Map<string, DeepSeekConnection>();
  private workspace?: Store;
  logger?: DeepSeekLogger;
  /** Called when a captcha rescue needs Chrome open (accountId tells us which profile). */
  onFallbackNeeded?: (accountId: string, sessionId: string | null) => void;

  initialize(workspace: Store, logger?: DeepSeekLogger) {
    this.workspace = workspace;
    if (logger) this.logger = logger;
    try {
      const saved = workspace.get<DeepSeekAccountInfo[]>(POOL_KEY, []);
      for (const m of saved || []) if (m && m.id) this.meta.set(m.id, m);
    } catch { /* first run */ }
  }

  private persist() {
    try { this.workspace?.update(POOL_KEY, [...this.meta.values()]); } catch { /* */ }
  }

  /** Add or refresh an account (bridge heartbeat / connect flow). Returns its id. */
  upsert(login: DeepSeekLogin, opts: { site?: string; label?: string } = {}): string {
    // A login from the same Chrome profile IS the same account even when the token
    // rotated: refresh it in place so existing chats keep working seamlessly.
    const dev = String(login.deviceId || "");
    if (dev) {
      const dev6 = dev.slice(0, 6);
      for (const m of this.meta.values()) {
        // exact device match, OR the account id still carries this device's 6-char
        // fingerprint (accounts saved by older versions have no deviceId field)
        const same = m.deviceId === dev || (dev.length >= 6 && m.id.endsWith("-" + dev6));
        if (same) {
          const info = { ...m, deviceId: dev, paused: false as const, pausedReason: null };
          this.meta.set(m.id, info);
          // drop ghost duplicates older versions minted for this same device
          for (const g of [...this.meta.values()]) {
            if (g.id !== m.id && (g.deviceId === dev || (dev.length >= 6 && g.id.endsWith("-" + dev6)))) {
              this.meta.delete(g.id);
              this.conns.delete(g.id);
            }
          }
          this.persist();
          this.conn(m.id).setLogin(login);
          return m.id;
        }
      }
    }
    const id = deepSeekAccountId(login);
    const existing = this.meta.get(id);
    const info: DeepSeekAccountInfo = existing
      ? { ...existing, paused: false, pausedReason: null }
      : {
          id,
          site: opts.site || "deepseek",
          label: opts.label || `Account ${this.meta.size + 1}`,
          paused: false,
          pausedReason: null,
          lastUsedAt: 0,
          deviceId: dev,
        };
    this.meta.set(id, info);
    this.persist();
    this.conn(id).setLogin(login);
    return id;
  }

  /** The per-account connection (own sessions, pacing, captcha state). */
  conn(id: string): DeepSeekConnection {
    let c = this.conns.get(id);
    if (!c) {
      c = new DeepSeekConnection();
      c.accountId = id;
      if (this.workspace) {
        // Isolated persistence per account so N connections never clobber each other.
        const ws = this.workspace;
        c.initialize({
          get: <T,>(key: string, dflt: T) => ws.get<T>(`${key}::${id}`, dflt),
          update: (key: string, value: unknown) => ws.update(`${key}::${id}`, value),
        });
      }
      if (this.logger) c.logger = this.logger;
      if (this.onFallbackNeeded) c.onFallbackNeeded = (sid) => this.onFallbackNeeded!(id, sid);
      this.conns.set(id, c);
    }
    return c;
  }

  /** Forget every account and its connection (unlink all profiles). */
  reset(): void {
    for (const c of this.conns.values()) { try { c.dispose(); } catch { /* */ } }
    this.meta.clear();
    this.conns.clear();
    this.persist();
  }

  list(): DeepSeekAccountInfo[] { return [...this.meta.values()]; }

  get(id: string): DeepSeekAccountInfo | undefined { return this.meta.get(id); }

  /**
   * The registry's first-registered account. Used only as a fallback identity when a
   * caller has no specific account in hand - it is NOT a privileged "boss" role.
   */
  primaryId(): string | null {
    const first = this.list()[0];
    return first ? first.id : null;
  }

  /** Remember that this profile is parked (captcha to solve / token to paste). */
  setBlocked(id: string, kind: "captcha" | "token" | null) {
    const info = this.meta.get(id);
    if (!info) return;
    info.blocked = kind;
    this.persist();
  }

  /** Give an account a friendly name (the Chrome profile name, from the link wizard). */
  relabel(id: string, label: string) {
    const info = this.meta.get(id);
    if (!info || !label.trim()) return;
    info.label = label.trim();
    this.persist();
  }

  /** Remember which Chrome profile directory belongs to this account (link wizard). */
  setProfile(id: string, dir: string) {
    const info = this.meta.get(id);
    if (!info || !dir) return;
    info.profilePath = dir;
    this.persist();
  }

  /**
   * Re-linking a profile is a repair: the fresh login REPLACES whatever account
   * previously carried that profile's label (a changed token never piles up copies).
   */
  replaceByLabel(label: string, keepId: string) {
    for (const a of [...this.meta.values()]) {
      if (a.id !== keepId && a.label === label) {
        this.meta.delete(a.id);
        this.conns.delete(a.id);
      }
    }
    this.persist();
  }

  pause(id: string, reason: string) {
    const info = this.meta.get(id);
    if (!info) return;
    info.paused = true;
    info.pausedReason = reason;
    this.persist();
  }

  resume(id: string) {
    const info = this.meta.get(id);
    if (!info) return;
    info.paused = false;
    info.pausedReason = null;
    this.persist();
  }

  touch(id: string) {
    const info = this.meta.get(id);
    if (!info) return;
    info.lastUsedAt = Date.now();
    this.persist();
  }

  /** Least-recently-used healthy account — how sends spread to avoid captchas. */
  pick(preferId?: string | null): string | null {
    if (preferId) {
      const p = this.meta.get(preferId);
      if (p && !p.paused) return preferId;
    }
    const healthy = this.list().filter((a) => !a.paused).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    return healthy.length ? healthy[0].id : null;
  }
}

/** Shared registry instance (the extension keeps one pool). */
export const deepseekAccounts = new DeepSeekAccountPool();
