/**
 * The Meta AI login handoff, the same way DeepSeek's works: Kairo listens on a local port, the
 * Meta bridge in the Chrome profile you already use reads that profile's meta.ai cookies and
 * posts them here. No copying, no pasting, no devtools.
 *
 * Only a browser extension may talk to this port (a web page cannot forge the Origin), the body
 * must be JSON, and the cookies must contain `datr` + `ecto_1_sess`. Crucially, the cookies in use
 * are replaced ONLY after meta.ai has accepted the new ones — a bridge that sends a dead session
 * from a stale profile must never knock out a login that still works.
 */
import type { IncomingMessage, ServerResponse } from "http";
import { adoptMetaLoginCookies, cookieProblem, verifyMetaLoginCookies } from "./meta-login";

/** Ports the Meta bridge tries, in order. DeepSeek owns 8787-8791; these never collide with it. */
export const META_CONNECT_PORTS = [8792, 8793, 8794, 8795, 8796];

export type MetaConnectEvent =
  | { type: "listening"; port: number }
  | { type: "connected"; cookies: string }
  | { type: "error"; message: string };

/**
 * Turn whatever the bridge sent into one `Cookie:` header value.
 *
 * Accepts the header itself (`{cookie: "datr=…; ecto_1_sess=…"}`) or the list of cookie objects
 * `chrome.cookies.getAll()` returns (`{cookies: [{name, value}, …]}`), so the bridge can stay a
 * few lines and either shape works.
 */
export function cookieHeaderFrom(body: any): string {
  const direct = typeof body?.cookie === "string" ? body.cookie : typeof body?.cookies === "string" ? body.cookies : "";
  if (direct.trim()) return direct.trim();
  const list = Array.isArray(body?.cookies) ? body.cookies : Array.isArray(body?.list) ? body.list : [];
  // One value per name. `chrome.cookies.getAll` returns the same name several times (datr exists for
  // .meta.ai and www.meta.ai, and for each path); a header with two `datr=` entries makes the server
  // pick whichever it sees first, so a session could look half signed-in. The most specific cookie
  // (longest domain, then longest path) is the one the browser would send to www.meta.ai.
  const picked = new Map<string, { value: string; domain: string; path: string }>();
  for (const c of list) {
    if (!c || typeof c.name !== "string" || typeof c.value !== "string") continue;
    // A cookie name is a token; anything else would corrupt the header we build.
    if (!/^[A-Za-z0-9_.\-]+$/.test(c.name)) continue;
    // A value carrying a separator or a newline would break (or split) the header.
    if (/[;\r\n\0]/.test(c.value)) continue;
    const domain = typeof c.domain === "string" ? c.domain : "";
    const path = typeof c.path === "string" ? c.path : "";
    const prev = picked.get(c.name);
    if (!prev) { picked.set(c.name, { value: c.value, domain, path }); continue; }
    if (domain.length + path.length > prev.domain.length + prev.path.length) picked.set(c.name, { value: c.value, domain, path });
  }
  return [...picked].map(([name, v]) => `${name}=${v.value}`).join("; ");
}

export class MetaConnect {
  private server: any = null;
  private cb: ((e: MetaConnectEvent) => void) | null = null;
  private waiting = false;
  private idleTimer: any = null;
  /** Increments on every start/stop, so a timer from an older attempt can never act on a newer one. */
  private session = 0;
  /** A login has already been accepted in this connect session (first one wins). */
  private confirmed = false;

  /**
   * `verify` is injectable so tests never touch the network, and `ports` (0 = any free port) so
   * tests never fight over the real range.
   */
  constructor(
    private readonly verify: (cookies: string) => Promise<{ ok: boolean; error?: string }> = verifyMetaLoginCookies,
    private readonly ports: number[] = META_CONNECT_PORTS,
    /** Waits, injectable so the timer behaviour can be tested without waiting minutes. */
    private readonly waits: { idle: number; afterSuccess: number } = { idle: 5 * 60_000, afterSuccess: 15_000 },
  ) {}

  isConnecting(): boolean { return this.waiting; }
  port(): number | null { return this.server?.address?.()?.port ?? null; }

  /** Start listening and report progress to `onStatus`. Safe to call twice. */
  startConnect(onStatus: (e: MetaConnectEvent) => void): void {
    this.cb = onStatus;
    this.waiting = true;
    this.confirmed = false;
    const session = ++this.session;
    this.ensureServer();
    // A listener nobody answers must not sit open for the whole session: five minutes is plenty
    // to sign in and press the bridge, and closing it quietly leaves no port behind.
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      // An attempt that has already been replaced or stopped must not speak for this one.
      if (session !== this.session || !this.waiting) return;
      this.waiting = false;
      this.cb?.({ type: "error", message: "stopped waiting after five minutes" });
      this.stopConnect();
    }, this.waits.idle);
    this.idleTimer?.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  stopConnect(): void {
    this.waiting = false;
    this.cb = null;
    this.session++;
    this.clearIdle();
    try { this.server?.close(); } catch { /* already closed */ }
    this.server = null;
  }

  private ensureServer(): void {
    if (this.server) { this.cb?.({ type: "listening", port: this.port() ?? 0 }); return; }
    const http = require("http") as typeof import("http");
    const attempt = (idx: number): void => {
      if (idx >= this.ports.length) { this.cb?.({ type: "error", message: `all local ports are busy (${this.ports.join(", ")})` }); return; }
      const port = this.ports[idx];
      const server = http.createServer((req, res) => this.handle(req, res));
      server.on("error", () => { try { server.close(); } catch { /* */ } attempt(idx + 1); });
      this.server = server;
      server.listen(port, "127.0.0.1", () => {
        if (this.waiting) this.cb?.({ type: "listening", port });
      });
    };
    attempt(0);
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const cors: Record<string, string> = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "content-type": "application/json",
    };
    const origin = String(req.headers.origin || "");
    const fromExtension = origin === "" || origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://");
    const url = String(req.url || "").split("?")[0];
    if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }
    if (!fromExtension) { res.writeHead(403, cors); res.end(JSON.stringify({ ok: false, error: "only a browser extension may connect" })); return; }

    if (req.method === "GET" && (url === "/kairo-meta-ping" || url === "/kairo-meta-login")) {
      res.writeHead(200, cors);
      res.end(JSON.stringify({ ok: true, app: "kairo-meta", waiting: this.waiting }));
      return;
    }
    if (req.method !== "POST" || url !== "/kairo-meta-login") { res.writeHead(404, cors); res.end(JSON.stringify({ ok: false })); return; }
    if (!String(req.headers["content-type"] || "").includes("application/json")) { res.writeHead(415, cors); res.end(JSON.stringify({ ok: false, error: "send JSON" })); return; }

    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 256 * 1024) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = null; }
      if (!body || typeof body !== "object") { res.writeHead(400, cors); res.end(JSON.stringify({ ok: false, error: "that was not JSON" })); return; }
      const header = cookieHeaderFrom(body);
      const problem = cookieProblem(header);
      if (problem) {
        // Answered immediately: the popup can show the bridge's own explanation.
        res.writeHead(400, cors);
        res.end(JSON.stringify({ ok: false, error: problem }));
        return;
      }
      // Two Chrome windows can both answer (Kairo opens one profile, another may already be
      // open on meta.ai). The first verified login wins: a second one never silently replaces
      // the account that is already connected.
      if (this.confirmed) {
        res.writeHead(200, cors);
        res.end(JSON.stringify({ ok: true, ignored: true }));
        return;
      }
      // Answered first (the bridge has a short timeout), adopted only if meta.ai agrees.
      res.writeHead(200, cors);
      res.end(JSON.stringify({ ok: true, checking: true }));
      void this.confirm(header);
    });
  }

  /** Check the cookies with meta.ai, then tell the caller what really happened. */
  private async confirm(cookies: string): Promise<void> {
    if (this.confirmed) return;
    const session = this.session;
    let result: { ok: boolean; error?: string };
    try {
      result = await this.verify(cookies);
    } catch (e: any) {
      result = { ok: false, error: String(e?.message || e) };
    }
    if (result.ok) {
      if (this.confirmed) return;
      this.confirmed = true;
      // Verified: this is now the login in use, and the host persists it.
      adoptMetaLoginCookies(cookies);
      this.waiting = false;
      this.cb?.({ type: "connected", cookies });
      // Nothing else is expected; close shortly so no port is held open for the session. The old
      // five-minute timer is cleared here: leaving it armed let it fire during a LATER connect and
      // announce "stopped waiting" while the user was still signing in.
      this.clearIdle();
      this.idleTimer = setTimeout(() => { if (session === this.session) this.stopConnect(); }, this.waits.afterSuccess);
      this.idleTimer?.unref?.();
    } else {
      // Keep waiting: the user may be signed out in that profile and can try again. The login
      // already in use is left exactly as it was.
      this.cb?.({ type: "error", message: result.error || "meta.ai did not accept those cookies" });
    }
  }
}

export const metaConnect = new MetaConnect();
