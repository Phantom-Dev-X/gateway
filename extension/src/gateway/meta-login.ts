/**
 * Meta AI (logged in) transport — the same DGW socket as anonymous, but authenticated with the
 * user's meta.ai cookies, and with Thinking mode on.
 *
 * Everything hard about this is already solved inside the vendored client: `ecto_1_sess` is a
 * cookie, but the socket wants a short-lived `ecto1:` token, and `AuthBase._getIdentity()` mints
 * a fresh one from the site's server-rendered HTML on every connection. So the user only ever
 * pastes cookies, never a token, and a token that goes stale is retried automatically.
 *
 * Two consequences the user must be told about, and which the command text repeats:
 *  - cookies expire (hours to days), so the login has to be refreshed now and then;
 *  - meta.ai has no temporary chat, so conversations created here appear in the account's
 *    history. Use a throwaway Meta account, not the one tied to your email and photos.
 */
import { createRequire } from "module";
import { repairJsonText, type MetaAnonClient, type MetaAnonReply, type MetaMode, type MetaFileInput } from "./meta-anon";

const requireCjs = createRequire(__filename);

/** Cookies are held here because the provider registry has no access to VS Code's secrets API. */
let cookies: string | null = null;
export function setMetaLoginCookies(value: string | null): void {
  cookies = (value || "").trim() || null;
}
export function hasMetaLoginCookies(): boolean {
  return !!cookies;
}

/** The cookies in use. Never logged, never sent anywhere but meta.ai. */
export function getMetaLoginCookies(): string | null {
  return cookies;
}

let persister: ((value: string) => void) | null = null;
/**
 * The host saves an accepted login (VS Code Secret Storage). Called only for cookies meta.ai has
 * already accepted, so a bridge that sends a dead session can never replace a working one.
 */
export function onMetaLoginAccepted(fn: ((value: string) => void) | null): void {
  persister = fn;
}

/** Keep a login that has been verified, and let the host persist it. */
export function adoptMetaLoginCookies(value: string): void {
  setMetaLoginCookies(value);
  try { persister?.(String(value).trim()); } catch { /* a memory-only login still works */ }
}

let authFailure: ((reason: string) => void) | null = null;
let lastFailureAt = 0;
/** Called when meta.ai rejects the session, at most once a minute, so the user can reconnect. */
export function onMetaAuthFailure(fn: ((reason: string) => void) | null): void {
  authFailure = fn;
}

/**
 * Is this error "your login is gone" rather than "that request failed"? Rate limiting is NOT a
 * login problem (reconnecting would not help), so it is deliberately excluded.
 */
export function isMetaAuthError(err: any): boolean {
  const text = String(err?.message || err || "");
  if (/rate limit|GLOBAL_RATE_LIMITED|too many/i.test(text)) return false;
  return /served no access token|cookies? (are )?(expired|invalid)|not a logged-in session|signed out|BOT_CHECK|__rd_verify_|unauthor|\b4003\b|sign in/i.test(text);
}

/** Tell the host, once, that the session must be refreshed. */
function reportAuthFailure(err: any): void {
  const now = Date.now();
  if (now - lastFailureAt < 60_000) return;
  lastFailureAt = now;
  try { authFailure?.(explainAuthError(err)); } catch { /* the UI is optional */ }
}

/** Exposed for tests: forget when the last report happened. */
export function resetMetaAuthFailureClock(): void {
  lastFailureAt = 0;
}

/** What to tell the user when the model is picked before a login is pasted. */
export function missingMetaLoginMessage(): string {
  return (
    "Meta AI needs your meta.ai login. Fastest: pick Meta AI, then press “Open Chrome & connect Meta AI” " +
    "(or run “Kairo: Connect Meta AI from Chrome”); the bridge in that Chrome profile hands the login " +
    "over in one tap. By hand: run “Kairo: Set Meta AI cookies” and paste the cookie header from a " +
    "browser signed in to meta.ai (it needs at least `datr` and `ecto_1_sess`). Use a throwaway Meta " +
    "account: everything you send here is stored in that account's chat history."
  );
}

/** Reject input that clearly cannot work, before a network round trip. */
export function cookieProblem(value: string | null): string | null {
  const text = (value || "").trim();
  if (!text) return "No Meta AI login yet. Press “Open Chrome & connect Meta AI” (one tap), or paste the cookie header from a browser signed in to meta.ai.";
  if (text.length > 20000) return "That is far longer than a meta.ai cookie header. Paste only the cookie header.";
  const has = (name: string) => new RegExp(`(^|[;\\s"'{])${name}\\s*=`, "i").test(text);
  if (!has("datr")) return "These cookies have no `datr`. Copy the whole cookie header from a signed-in meta.ai tab.";
  if (!has("ecto_1_sess")) return "These cookies have no `ecto_1_sess`. That is the session cookie — sign in on meta.ai and copy again.";
  return null;
}

function loadAuth(): { AuthChat: new (opts: any) => any; AuthImageGen: new (opts: any) => any } {
  const g = globalThis as any;
  if (typeof g.WebSocket !== "function") {
    // node18 (VS Code's host) has no global WebSocket; static requires so esbuild inlines both.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    g.WebSocket = require("ws");
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const lib = require("../vendor/metaai-reversed/index.js");
  if (!lib || typeof lib.AuthChat !== "function") throw new Error("The vendored metaai-reversed client is missing AuthChat.");
  if (typeof lib.AuthImageGen !== "function") throw new Error("The vendored metaai-reversed client is missing AuthImageGen.");
  return lib as { AuthChat: new (opts: any) => any; AuthImageGen: new (opts: any) => any };
}

/** Turn the client's error strings into something a person can act on. */
export function explainAuthError(err: any): string {
  const text = String((err && err.message) || err || "").trim();
  if (/no access token|NOT_LOGGED_IN/i.test(text)) {
    return "your meta.ai cookies are expired or not a logged-in session. Open meta.ai, sign in, copy the cookies again, and run “Kairo: Set Meta AI cookies”.";
  }
  if (/BOT_CHECK_REPEATED|__rd_verify_/i.test(text)) {
    return "meta.ai's bot check refused this connection. It is tied to your IP — try again shortly, from a normal home connection.";
  }
  if (/4003|rejected the access token/i.test(text)) {
    return "meta.ai rejected the connection token. This clears itself on the next turn; if it keeps happening, paste fresh cookies.";
  }
  if (/GLOBAL_RATE_LIMITED/i.test(text)) return "meta.ai is rate limiting this account. Wait a little and try again.";
  return text.slice(0, 400);
}

/**
 * Logged-in chat with the same shape as the anonymous client, plus Thinking mode and its
 * reasoning stream.
 */
export class AuthMetaChat implements MetaAnonClient {
  private chat: any = null;
  /** Which cookies the cached connection was opened with. */
  private builtWith: string | null = null;
  /** The last reply exactly as Meta sent it, for diagnostics (never sent anywhere). */
  lastRaw = "";

  constructor(private readonly mode: MetaMode = "thinking") {}

  /**
   * The connection is reused across turns, but a login that changed must not be: cookies are read
   * once, when the socket is opened. After a reconnect (bridge or paste) the old connection would
   * keep presenting the dead session, so it is dropped and rebuilt with the new cookies.
   */
  private instance(): any {
    const problem = cookieProblem(cookies);
    if (problem) throw new Error(problem);
    if (this.chat && this.builtWith !== cookies) {
      try { this.chat.close?.(); } catch { /* already gone */ }
      this.chat = null;
    }
    if (!this.chat) {
      this.chat = new (loadAuth().AuthChat)({ cookies: cookies!, mode: this.mode });
      this.builtWith = cookies;
    }
    return this.chat;
  }

  async ask(
    prompt: string,
    opts: { signal?: AbortSignal; conversationId?: string | null; onReasoning?: (text: string) => void; mode?: MetaMode; files?: MetaFileInput[] } = {},
  ): Promise<MetaAnonReply> {
    if (opts.signal?.aborted) {
      const e: any = new Error("The request was stopped.");
      e.name = "AbortError";
      throw e;
    }
    const chat = this.instance();
    const options: any = { mode: opts.mode || this.mode };
    if (opts.files && opts.files.length) options.files = opts.files;
    if (opts.conversationId) options.conversationId = opts.conversationId;
    if (opts.onReasoning) {
      // The client reports the growing thinking text as deltas; pass them straight through.
      options.onThinking = ({ text }: { text: string }) => { try { opts.onReasoning!(text); } catch { /* UI */ } };
    }
    let raw: any;
    try {
      raw = await chat.complete(prompt, options);
    } catch (err: any) {
      // A dead session is not a normal failure: it needs the user, so say so once and clearly.
      if (isMetaAuthError(err)) reportAuthFailure(err);
      throw err;
    }
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    this.lastRaw = text;
    const fixed = repairJsonText(text);
    return { text: fixed.text, repaired: fixed.repaired, conversationId: chat._lastResponse?.conversationId || null };
  }

  /** The thinking text of the last turn (for the reasoning pane, when it was not streamed). */
  get thinking(): string {
    const blocks = this.chat?._lastResponse?.thinking;
    return Array.isArray(blocks) ? blocks.map((b: any) => b?.body || "").join("\n\n") : "";
  }

  reset(): void {
    try { this.chat?.resetSession?.(); } catch { /* already gone */ }
  }

  close(): void {
    try { this.chat?.close?.(); } catch { /* already gone */ }
    this.chat = null;
  }
}

/**
 * Check cookies without spending a chat turn: this is the same identity load every connection
 * does, so it answers the only question that matters — is this session still good?
 */
export async function verifyMetaLoginCookies(value: string = cookies || ""): Promise<{ ok: boolean; error?: string }> {
  const problem = cookieProblem(value);
  if (problem) return { ok: false, error: problem };
  try {
    const chat = new (loadAuth().AuthChat)({ cookies: value.trim(), mode: "instant" });
    const identity = await chat._getIdentity();
    if (!identity || !identity.accessToken) return { ok: false, error: "meta.ai did not return a session token. Sign in again and copy fresh cookies." };
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: explainAuthError(err) };
  }
}

/**
 * Draw a picture with Meta's image model (Muse Image, through the site's `imagine` tool).
 *
 * There is no image endpoint and no size parameter: you ask the chat for a picture and the bytes
 * come back. Aspect ratio is therefore part of the prompt ("portrait, 9:16"). The client deletes
 * the conversation afterwards by default, which is why a generated picture does not linger in the
 * account's history.
 *
 * Logged out, meta.ai will confidently describe a picture it never made; this therefore refuses
 * to run without cookies rather than returning prose.
 */
export async function generateMetaImage(
  prompt: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ bytes: Buffer; mime: string; width?: number; height?: number }> {
  const text = String(prompt || "").trim();
  if (!text) throw new Error("generate_image needs a prompt describing the picture.");
  const problem = cookieProblem(cookies);
  if (problem) throw new Error(`Generating images needs a Meta AI login (${problem}) Run “Kairo: Connect Meta AI from Chrome” (one tap) or “Kairo: Set Meta AI cookies”, then try again.`);
  if (opts.signal?.aborted) {
    const e: any = new Error("The request was stopped.");
    e.name = "AbortError";
    throw e;
  }
  const gen = new (loadAuth().AuthImageGen)({ cookies: cookies!, mode: "instant" });
  try {
    const result = await gen.generate(text, { download: true });
    const image = (result && result.images && result.images[0]) || null;
    if (!image || !image.bytes) {
      throw new Error("Meta AI answered without a picture. Try rephrasing (or say “generate an image of …”).");
    }
    return { bytes: Buffer.from(image.bytes), mime: image.mimeType || "image/webp", width: image.width, height: image.height };
  } catch (err: any) {
    if (err?.name === "AbortError") throw err;
    if (/ImageGenRefusal/i.test(String(err?.name || "")) || /refus/i.test(String(err?.message || ""))) {
      throw new Error(`Meta AI refused to draw that: ${String(err.message || "").slice(0, 300)}`);
    }
    if (isMetaAuthError(err)) reportAuthFailure(err);
    throw new Error(`Meta AI could not draw that: ${explainAuthError(err)}`);
  } finally {
    try { gen.close?.(); } catch { /* already gone */ }
  }
}
