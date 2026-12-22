/**
 * DeepSeek web adapter for Kairo (headless — no Chrome in the loop).
 *
 * Talks to chat.deepseek.com's web API directly: creates a chat session, solves the
 * DeepSeekHashV1 proof-of-work, sends one compact prompt per turn (the SERVER keeps the
 * history and its own wrapper), and decodes the SSE reply (THINK + RESPONSE fragments).
 * Ports the batch-2 tested core (pow.js / ds-stream.js / deepseek-client.js).
 *
 * Per-chat state (session id, parent pointer, sent-up-to, DeepThink on/off, wrap-pending)
 * is kept here and mirrored into workspace state. At >=60% context usage the chat is
 * wrapped into a fresh DeepSeek session with a recall recap (the accepted wrap rule).
 */

const STATE_KEY = "kairo.deepseek.chats";
const LOGIN_KEY = "kairo.deepseek.login";

export interface DeepSeekLogin {
  token: string;
  deviceId: string;
  hifLeim: string;
  shumeiDeviceId: string;
  timezoneOffset?: number;
}

/** Tokens arrive pasted or harvested — normalize to the exact bearer form DeepSeek accepts. */
/** Stable per-account identity (token prefix + length + device) for multi-account routing. */
export function deepSeekAccountId(login: DeepSeekLogin): string {
  const t = normalizeDeepSeekToken((login as any)?.token) || "";
  return `ds-${t.slice(0, 8)}${t.length}-${String((login as any)?.deviceId || "").slice(0, 6)}`;
}

export function normalizeDeepSeekToken(raw: unknown): string {
  let t = String(raw ?? "").trim().replace(/^Bearer\s+/i, "");
  if (t.startsWith('"') && t.endsWith('"')) {
    try { t = JSON.parse(t); } catch { /* keep as-is */ }
  }
  return String(t).trim();
}

function defaultTimezoneOffset(): number {
  return -new Date().getTimezoneOffset() * 60;
}

/* ---------------- diagnostics log (headless mode: this is the only window into what was sent) ---------------- */

export interface DeepSeekLogger {
  write(entry: Record<string, unknown>): void;
}

/** JSONL file logger. Entries never contain the token (callers pass redacted fields). */
export function createFileLogger(filePath: string): DeepSeekLogger {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  return {
    write(entry) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.appendFileSync(filePath, JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n");
      } catch { /* logging must never break a send */ }
    },
  };
}

export function redactLogin(login: DeepSeekLogin | undefined): Record<string, unknown> {
  if (!login) return { loggedIn: false };
  return { loggedIn: true, tokenChars: login.token.length, tokenHead: login.token.slice(0, 4), deviceId: login.deviceId, hasHifLeim: !!login.hifLeim, hasShumei: !!login.shumeiDeviceId, timezoneOffset: login.timezoneOffset };
}

/** What a DeepSeek reply looked like, without any of its data (used when a shape is unexpected). */
function describeReply(data: any): string {
  try {
    if (data == null) return "empty body";
    if (typeof data !== "object") return `body: ${String(data).slice(0, 80)}`;
    const code = data.code === undefined ? "?" : String(data.code);
    const msg = typeof data.msg === "string" && data.msg ? `msg=\u0022${data.msg.slice(0, 120)}\u0022` : "";
    const d = data.data;
    const dKeys = d && typeof d === "object" ? Object.keys(d).slice(0, 6).join("|") : String(d);
    return `code=${code}${msg ? " " + msg : ""} data=${dKeys || "(none)"}`;
  } catch {
    return "unreadable body";
  }
}

export class DeepSeekError extends Error {
  code: string | number;
  constructor(message: string, code: string | number) { super(message); this.name = "DeepSeekError"; this.code = code; }
}

/* ---------------- DeepSeekHashV1 (verified against published golden vectors) ---------------- */

const RC_HI = new Uint32Array(24);
const RC_LO = new Uint32Array(24);
{
  const RC = [
    "0000000000000001", "0000000000008082", "800000000000808a", "8000000080008000",
    "000000000000808b", "0000000080000001", "8000000080008081", "8000000000008009",
    "000000000000008a", "0000000000000088", "0000000080008009", "000000008000000a",
    "000000008000808b", "800000000000008b", "8000000000008089", "8000000000008003",
    "8000000000008002", "8000000000000080", "000000000000800a", "800000008000000a",
    "8000000080008081", "8000000000008080", "0000000080000001", "8000000080008008",
  ];
  for (let i = 0; i < 24; i++) { RC_HI[i] = parseInt(RC[i].slice(0, 8), 16) >>> 0; RC_LO[i] = parseInt(RC[i].slice(8), 16) >>> 0; }
}

const ROT = new Uint8Array(25);
{
  const R = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
  for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) ROT[x * 5 + y] = R[x][y];
}

function keccakF(hi: Uint32Array, lo: Uint32Array) {
  const chi = new Uint32Array(5), clo = new Uint32Array(5);
  const bhi = new Uint32Array(25), blo = new Uint32Array(25);
  for (let rnd = 1; rnd < 24; rnd++) {
    for (let x = 0; x < 5; x++) {
      let h = 0, l = 0;
      for (let y = 0; y < 5; y++) { const i = x * 5 + y; h ^= hi[i]; l ^= lo[i]; }
      chi[x] = h; clo[x] = l;
    }
    for (let x = 0; x < 5; x++) {
      const ph = chi[(x + 4) % 5], pl = clo[(x + 4) % 5];
      const rh = chi[(x + 1) % 5], rl = clo[(x + 1) % 5];
      const dh = ph ^ ((rh << 1) | (rl >>> 31));
      const dl = pl ^ ((rl << 1) | (rh >>> 31));
      for (let y = 0; y < 5; y++) { const i = x * 5 + y; hi[i] ^= dh; lo[i] ^= dl; }
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const i = x * 5 + y;
        const j = y * 5 + ((2 * x + 3 * y) % 5);
        const n = ROT[i];
        let nh: number, nl: number;
        if (n === 0) { nh = hi[i]; nl = lo[i]; }
        else if (n < 32) { nh = ((hi[i] << n) | (lo[i] >>> (32 - n))) >>> 0; nl = ((lo[i] << n) | (hi[i] >>> (32 - n))) >>> 0; }
        else if (n === 32) { nh = lo[i]; nl = hi[i]; }
        else { const m = n - 32; nh = ((lo[i] << m) | (hi[i] >>> (32 - m))) >>> 0; nl = ((hi[i] << m) | (lo[i] >>> (32 - m))) >>> 0; }
        bhi[j] = nh; blo[j] = nl;
      }
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const i = x * 5 + y;
        const i1 = ((x + 1) % 5) * 5 + y, i2 = ((x + 2) % 5) * 5 + y;
        hi[i] = (bhi[i] ^ ((~bhi[i1]) & bhi[i2])) >>> 0;
        lo[i] = (blo[i] ^ ((~blo[i1]) & blo[i2])) >>> 0;
      }
    }
    hi[0] = (hi[0] ^ RC_HI[rnd]) >>> 0;
    lo[0] = (lo[0] ^ RC_LO[rnd]) >>> 0;
  }
}

/** DeepSeekHashV1 of a message under 136 bytes (always true for POW inputs). */
export function dsHash(msg: string | Buffer): Buffer {
  const buf = Buffer.from(msg as never);
  if (buf.length >= 136) throw new Error("dsHash: single-block only (<136 bytes)");
  const block = Buffer.alloc(136);
  buf.copy(block);
  block[buf.length] = 0x06;
  block[135] ^= 0x80;
  const hi = new Uint32Array(25), lo = new Uint32Array(25);
  for (let j = 0; j < 17; j++) {
    const i = (j % 5) * 5 + ((j / 5) | 0);
    lo[i] = block.readUInt32LE(j * 8);
    hi[i] = block.readUInt32LE(j * 8 + 4);
  }
  keccakF(hi, lo);
  const out = Buffer.alloc(32);
  for (let j = 0; j < 4; j++) {
    const i = (j % 5) * 5 + ((j / 5) | 0);
    out.writeUInt32LE(lo[i], j * 8);
    out.writeUInt32LE(hi[i], j * 8 + 4);
  }
  return out;
}

export function solvePow(p: { salt: string; expireAt: number; challenge: string; difficulty: number }): number {
  const target = Buffer.from(String(p.challenge), "hex");
  const prefix = `${p.salt}_${p.expireAt}_`;
  for (let nonce = 0; nonce < p.difficulty; nonce++) {
    if (dsHash(prefix + nonce).equals(target)) return nonce;
  }
  throw new DeepSeekError(`POW: no solution below difficulty ${p.difficulty} (expired challenge?)`, "POW");
}

/**
 * The same search, but handing the event loop back between slices.
 *
 * One hash costs ~14us, so the average solve at DeepSeek's difficulty (144000) is ~1s and the
 * worst case ~2s. Run as one synchronous loop that froze the whole extension host — the queue
 * countdown, the profile panel and every other chat stalled for a second on each solve. The
 * search is unchanged; it just yields every SLICE nonces so timers and messages can run.
 */
export async function solvePowAsync(
  p: { salt: string; expireAt: number; challenge: string; difficulty: number },
  signal?: AbortSignal,
): Promise<number> {
  const target = Buffer.from(String(p.challenge), "hex");
  const prefix = `${p.salt}_${p.expireAt}_`;
  for (let nonce = 0; nonce < p.difficulty; nonce++) {
    if (nonce > 0 && nonce % POW_YIELD_EVERY === 0) {
      if (signal?.aborted) {
        const e: any = new Error("The request was stopped.");
        e.name = "AbortError";
        throw e;
      }
      await new Promise<void>((r) => setImmediate(r));
    }
    if (dsHash(prefix + nonce).equals(target)) return nonce;
  }
  throw new DeepSeekError(`POW: no solution below difficulty ${p.difficulty} (expired challenge?)`, "POW");
}

/** Nonces solved between yields; ~230ms of work, small enough to feel instant. */
const POW_YIELD_EVERY = 16384;

function buildPowResponse(p: { algorithm?: string; challenge: string; salt: string; answer: number; signature: string; targetPath: string }): string {
  return Buffer.from(JSON.stringify({
    algorithm: p.algorithm || "DeepSeekHashV1",
    challenge: p.challenge, salt: p.salt, answer: p.answer, signature: p.signature, target_path: p.targetPath,
  })).toString("base64");
}

/* ---------------- SSE decoder (JSON-patch delta protocol) ---------------- */

export interface DSEvent {
  type: "ready" | "fragment" | "usage" | "usageBreakdown" | "status" | "title" | "close" | "event" | "raw";
  [k: string]: unknown;
}

export function createDecoder(): { feed(text: string): DSEvent[]; flush(): DSEvent[] } {
  let buf = "";
  let evName = "";
  let lastPath: string | null = null;
  let lastOp = "SET";
  const response: any = { fragments: [] };

  const emitFragments = (out: DSEvent[], list: any[]) => {
    for (const f of list || []) out.push({ type: "fragment", id: f.id, kind: f.type, content: f.content || "" });
  };

  const applyPatch = (full: string, op: string, v: unknown, out: DSEvent[]) => {
    const segs = String(full).split("/").filter(Boolean);
    if (!segs.length || segs[0] !== "response") return;
    let node: any = response;
    let owner: any = null;
    for (let i = 1; i < segs.length - 1; i++) {
      const key = segs[i];
      if (Array.isArray(node)) {
        const idx = key === "-1" ? node.length - 1 : Number(key);
        if (!node[idx] || typeof node[idx] !== "object") node[idx] = {};
        node = node[idx];
        owner = node;
      } else {
        const nextIsIndex = segs[i + 1] === "-1" || /^\d+$/.test(segs[i + 1]);
        if (node[key] == null) node[key] = nextIsIndex ? [] : {};
        node = node[key];
        if (key === "fragments") owner = null;
      }
    }
    const lastKey = segs[segs.length - 1];
    let holder: any, key: string | number;
    if (Array.isArray(node)) {
      const idx = lastKey === "-1" ? node.length - 1 : Number(lastKey);
      holder = node; key = idx;
      owner = node[idx] && typeof node[idx] === "object" ? node[idx] : owner;
    } else { holder = node; key = lastKey; }
    const old = holder[key];
    holder[key] = op === "APPEND" ? (old == null ? v : String(old) + String(v)) : v;

    if (full === "response/fragments" && Array.isArray(v)) emitFragments(out, v);
    else if (owner && owner.id != null && /content$/.test(full)) out.push({ type: "fragment", id: owner.id, kind: owner.type, content: owner.content || "" });
    if (full === "response/accumulated_token_usage") out.push({ type: "usage", accumulated: v });
    if (full === "response/status" || full === "response/quasi_status") out.push({ type: "status", value: v });
    if (full === "response/usage_breakdown") {
      const text = (v as any)?.footer?.text || "";
      const m = /(\d+(?:\.\d+)?)\s*%/.exec(text);
      // The 60% wrap rule depends on this number, so never rely on the footer's wording
      // alone: DeepSeek also ships the same figure as `footer.progress`, a 0..1 fraction.
      // If the text is reworded or localised without a "%", the fraction still carries it.
      const prog = Number((v as any)?.footer?.progress);
      const fromProgress = Number.isFinite(prog) && prog > 0 ? (prog <= 1 ? prog * 100 : prog) : null;
      out.push({ type: "usageBreakdown", text, contextPercent: m ? Number(m[1]) : fromProgress, progress: (v as any)?.footer?.progress });
    }
  };

  const dispatch = (ev: string, line: string, out: DSEvent[]) => {
    let obj: any;
    try { obj = JSON.parse(line); } catch { out.push({ type: "raw", text: line }); return; }
    if (!obj || typeof obj !== "object") return;
    if (ev === "ready" || (obj.request_message_id != null && obj.response_message_id != null && obj.p == null)) {
      out.push({ type: "ready", requestMessageId: obj.request_message_id, responseMessageId: obj.response_message_id });
      return;
    }
    if (ev === "title") { out.push({ type: "title", content: obj.content || "" }); return; }
    if (ev === "close") { out.push({ type: "close" }); return; }
    if (ev && ev !== "ready" && ev !== "update_session" && ev !== "update_chat_status" && obj.p == null && obj.v == null) {
      out.push({ type: "event", name: ev, content: obj.content || obj.msg || "" });
      return;
    }
    if (obj.v && typeof obj.v === "object" && obj.v.response && obj.p == null) {
      const r = obj.v.response;
      if (Array.isArray(r.fragments)) response.fragments = r.fragments;
      for (const k of Object.keys(r)) if (k !== "fragments") response[k] = r[k];
      emitFragments(out, response.fragments);
      if (r.accumulated_token_usage != null) out.push({ type: "usage", accumulated: r.accumulated_token_usage });
      return;
    }
    if (obj.p != null) {
      lastPath = obj.p;
      lastOp = obj.o || "SET";
      if (lastOp === "BATCH" && Array.isArray(obj.v)) {
        for (const sub of obj.v) {
          if (!sub || sub.p == null) continue;
          applyPatch("response/" + String(sub.p).replace(/^response\//, ""), sub.o || "SET", sub.v, out);
        }
        return;
      }
      applyPatch(obj.p, lastOp, obj.v, out);
      return;
    }
    if (obj.v !== undefined && lastPath) applyPatch(lastPath, lastOp, obj.v, out);
  };

  return {
    feed(text: string) {
      buf += String(text);
      const out: DSEvent[] = [];
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) { evName = ""; continue; }
        if (line.startsWith("event:")) { evName = line.slice(6).trim(); continue; }
        if (line.startsWith("data:")) { dispatch(evName, line.slice(5).trim(), out); evName = ""; continue; }
        dispatch(evName, line.trim(), out);
      }
      return out;
    },
    flush() {
      const out: DSEvent[] = [];
      if (buf.trim()) { dispatch(evName, buf.trim(), out); buf = ""; }
      return out;
    },
  };
}

/* ---------------- prompt building (full / delta / wrap) ---------------- */

const { buildChatGPTPrompt, DS_WEB_MAX_PROMPT_BYTES } = require("./chatgpt-prompt.cjs") as {
  buildChatGPTPrompt: (messages: unknown[], tools: unknown[], opts?: { maxBytes?: number }) => string;
  DS_WEB_MAX_PROMPT_BYTES: number;
};
/**
 * NOTE: the web chat is reported to take only ~40,000 characters per send, but Kairo's own tool
 * schemas are 37,294 bytes of that on their own — every first-contact prompt is already over it
 * (measured: 39,351 bytes with a one-line message). So the ceiling stays at the transport's 60,000
 * and anything above 35,000 is logged instead, because trimming the tool schemas is the real fix.
 */
const buildForWeb = (messages: any[], tools: any[]) => buildChatGPTPrompt(messages, tools);

/**
 * Standing note on a profile's FIRST contact with a Kairo chat. Every profile keeps its own
 * DeepSeek chat, so results for calls it never made will arrive as deltas; without this the
 * model tends to re-derive (or contradict) work the rest of the rotation already did.
 */
const TEAM_BRIEFING = [
  "TEAM CONTEXT: you are one of several assistants working this project in rotation, and you are sharing one workspace with them.",
  "Tool results may arrive for actions you did not issue yourself in this chat — they were performed by another assistant earlier in the same task, or by an earlier turn of yours. Treat them as your own prior work: build on them, do not repeat them, and do not contradict them without checking.",
  "Your memory of this conversation belongs to this chat only. The workspace on disk is the truth; if a result may be stale, read the file again.",
  "Keep going from where the work stands. Never restart the task from scratch.",
].join("\n");

/** Append the standing team briefing to a full (first-contact / post-60%) prompt. */
function withBriefing(prompt: string, existingMessages: number): string {
  // Only worth saying once the task has actually got going.
  return existingMessages > 1 ? `${prompt}\n\n${TEAM_BRIEFING}` : prompt;
}

/** A stream that sends nothing at all for this long is stalled, not thinking. */
const STALL_MS = 90_000;
/** Thinking with no answer for this long is a failed turn, not a long one. */
const THINK_ONLY_MS = 240_000;

/** Above this a first-contact prompt is a replay of every file body: send a digest instead. */
const HANDOVER_TRIGGER_BYTES = 40_000;
/** Same rule in turns: past this many, a fresh chat gets the digest rather than the transcript. */
const HANDOVER_TRIGGER_MESSAGES = 24;
/** The digest itself is bounded, so one long task cannot produce another long prompt. */
const HANDOVER_DIGEST_CHARS = 6_000;

/**
 * A profile whose DeepSeek chat is new should not be handed the whole transcript. On a long task
 * that transcript is mostly file bodies the model itself wrote, which is exactly what makes the
 * prompt enormous and the reply slow. This builds a compact record instead: what was asked, what
 * was touched, what failed, and the newest turns. The workspace is the source of truth, and the
 * model can read any file it needs.
 */
export function handoverDigest(messages: any[], names: Map<string, string>): string {
  const requests: string[] = [];
  const files = new Map<string, { writes: number; edits: number }>();
  const commands: string[] = [];
  let lastNote = "";

  for (const m of messages) {
    if (!m) continue;
    if (m.role === "user") {
      const text = textOf(m.content).replace(/\s+/g, " ").trim();
      if (text && !/^\[Kairo(\s|:|\])/.test(text)) requests.push(text.slice(0, 140));
    }
    if (m.role === "assistant") {
      for (const tc of m.tool_calls || []) {
        const name = tc?.function?.name || "";
        let args: any = {};
        try { args = JSON.parse(tc?.function?.arguments || "{}"); } catch { args = {}; }
        const path = typeof args?.path === "string" ? args.path : "";
        if (path && (name === "write_file" || name === "edit_file")) {
          const f = files.get(path) || { writes: 0, edits: 0 };
          if (name === "write_file") f.writes += 1; else f.edits += 1;
          files.set(path, f);
        }
        if (name === "run_command" && typeof args?.command === "string") commands.push(args.command.replace(/\s+/g, " ").slice(0, 90));
      }
      const text = textOf(m.content).replace(/\s+/g, " ").trim();
      if (text) lastNote = text.slice(0, 300);
    }
  }

  const lines = [
    "WORK SO FAR — a compact record of this task. The full transcript was not resent (it is mostly file bodies, which is what makes these chats slow). The files on disk are current: read one when you need its exact text.",
  ];
  if (requests.length) {
    lines.push("", "Requests, in order:");
    requests.slice(-8).forEach((r, i) => lines.push(`${i + 1}. ${r}`));
  }
  if (files.size) {
    lines.push("", "Files created or edited (the workspace holds the current content):");
    for (const [path, f] of [...files].slice(-20)) {
      lines.push(`- ${path} — ${[f.writes ? `written ${f.writes}x` : "", f.edits ? `edited ${f.edits}x` : ""].filter(Boolean).join(", ")}`);
    }
  }
  if (commands.length) {
    lines.push("", "Commands run:", ...commands.slice(-6).map((c) => `- ${c}`));
  }
  if (lastNote) lines.push("", `Last thing you said: ${lastNote}`);
  return lines.join("\n").slice(0, HANDOVER_DIGEST_CHARS);
}

/** The conversation a fresh chat gets: instructions, the original ask, the digest, the newest turns. */
export function handoverConversation(messages: any[]): any[] {
  const system = messages.filter((m) => m?.role === "system");
  const rest = messages.filter((m) => m?.role === "system" ? false : true);
  if (!rest.length) return messages;
  const digest = handoverDigest(messages, toolNameMap(messages));
  const firstUser = rest.find((m) => m?.role === "user");
  const kept = rest.slice(-4);
  const out: any[] = [...system];
  if (firstUser && !kept.includes(firstUser)) {
    out.push({ role: "user", content: textOf(firstUser.content).slice(0, 600) });
    out.push({ role: "assistant", content: "[Kairo: the original request, kept for context.]" });
  }
  out.push({ role: "user", content: digest });
  out.push({ role: "assistant", content: "[Kairo: noted. Continuing from the record; reading files only as needed.]" });
  for (const m of kept) {
    if (m?.role === "tool") {
      const body = textOf(m.content);
      out.push({ ...m, content: body.length > 1200 ? `${body.slice(0, 1200)}\n…[trimmed: read_output with its id for the rest]` : body });
    } else if (m?.role === "assistant") {
      const calls = (m.tool_calls || []).map((tc: any) => ({ ...tc, function: { ...tc.function, arguments: String(tc?.function?.arguments || "").slice(0, 400) } }));
      out.push({ ...m, content: textOf(m.content).slice(0, 800), ...(calls.length ? { tool_calls: calls } : {}) });
    } else out.push(m);
  }
  return out;
}

/** First contact: the full contract, but a digest instead of a replayed transcript when it is big. */
export function firstContactPrompt(messages: any[], tools: any[]): string {
  // A long task never gets a replayed transcript: past this many turns the digest is both faster
  // and the thing that keeps the prompt the same size however many files were written.
  if (messages.length > HANDOVER_TRIGGER_MESSAGES) {
    return withBriefing(buildForWeb(handoverConversation(messages), tools), messages.length);
  }
  // buildChatGPTPrompt THROWS once the transport limit is passed, so the size cannot be measured
  // afterwards: a long task must fall back to the digest instead of failing the whole turn.
  let full: string | null = null;
  try {
    full = buildForWeb(messages, tools);
  } catch {
    full = null;
  }
  if (full && Buffer.byteLength(full, "utf8") <= HANDOVER_TRIGGER_BYTES) return withBriefing(full, messages.length);
  return withBriefing(buildForWeb(handoverConversation(messages), tools), Math.max(2, messages.length));
}

/** True when a prompt was built from the handover digest rather than the full transcript. */
export function isHandoverPrompt(prompt: string): boolean {
  return prompt.includes("WORK SO FAR —");
}

function formatFooter(_tools: unknown[]): string {
  return [
    "",
    "Reply with exactly ONE JSON object: {\"status\":\"complete\",\"answer\":\"…\"} or {\"status\":\"needs_results\",\"message\":\"optional brief update\",\"actions\":[{\"action\":\"name\",\"arguments\":{…}}]}. No Markdown, no DSML or tool-call tags — that one JSON object only.",
  ].join("\n");
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === "string" ? c : c?.text || "")).join("\n");
  return String(content ?? "");
}

export function toolNameMap(messages: any[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) {
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) if (tc?.id) map.set(tc.id, tc.function?.name || tc.name || "tool");
    }
  }
  return map;
}

/** A catch-up delta is allowed to be this big before old results collapse to markers. */
const DELTA_BUDGET_CHARS = 24000;
/** How many of the newest tool results always keep their full text. */
const DELTA_KEEP_RESULTS = 4;
/** Assistant turns from other profiles are summarised to this many characters. */
const DELTA_ASSISTANT_CHARS = 700;

/**
 * True when only a delta would travel but there is nothing to put in it: the history is exactly as
 * long as the last send (re-sent unchanged, or a request replaced in place). Sending the full prompt
 * again costs one long message; sending an empty delta costs the answer.
 */
export function needsFullPrompt(messageCount: number, sentUpTo: number): boolean {
  return sentUpTo > 0 && messageCount === sentUpTo;
}

/**
 * Prompt for a profile whose chat already holds this conversation.
 *
 * The delta is everything after `sentUpTo` — i.e. precisely the turns this chat has NOT
 * seen. That matters for the assistant messages: inside the delta window they were
 * produced by a DIFFERENT profile, so unlike the old single-chat design they must be
 * carried. Dropping them left each profile staring at tool results with no record of what
 * was asked or concluded.
 */
/**
 * The file a tool result is about, plus the fingerprint it carried. read_file prints
 * `File: path (lines a-b of n)` and `SHA-256: …`; write_file/edit_file print the same
 * fingerprint after the path. Anything without a fingerprint (a command, a search) is not
 * a file result and returns null.
 */
export function fileStamp(text: string): { path: string; sha: string } | null {
  const sha = /SHA-256: ([a-f0-9]{64})/.exec(text);
  if (!sha) return null;
  const p = /^File: (.+?) \(lines /m.exec(text) || /^(?:Wrote|Edited) (.+?)(?::| \(| \u2192|$)/m.exec(text);
  if (!p) return null;
  return { path: p[1].trim(), sha: sha[1] };
}

export function buildDeltaPrompt(delta: any[], tools: any[], names: Map<string, string>, seenEarlier: any[] = []): string {
  type Entry = { text: string; resultId?: string };
  const entries: Entry[] = [];

  for (const m of delta) {
    if (!m) continue;
    if (m.role === "assistant") {
      const text = textOf(m.content).trim();
      const called: string[] = ((m as any).tool_calls || []).map((tc: any) => tc?.function?.name).filter(Boolean);
      if (!text && !called.length) continue;
      const shown = text.length > DELTA_ASSISTANT_CHARS ? text.slice(0, DELTA_ASSISTANT_CHARS) + "…" : text;
      const head = "## Earlier step (another assistant on this project)" + (called.length ? `\nCalled: ${called.join(", ")}` : "");
      entries.push({ text: head + (shown ? `\n${shown}` : "") });
      continue;
    }
    if (m.role === "user") {
      entries.push({ text: "## User\n" + textOf(m.content) });
      continue;
    }
    if (m.role === "tool") {
      const raw = textOf(m.content);
      entries.push({ text: "## Result of " + (names.get(m.tool_call_id) || "tool") + "\n" + raw, resultId: String(m.tool_call_id || "") });
    }
  }

  if (!entries.length) entries.push({ text: "## User\nContinue the previous request and reply with the JSON answer." });

  // ---- A file this chat was ALREADY shown, unchanged: one line instead of the whole file. A
  // profile that never saw it still gets the content, because `seenEarlier` is exactly what this
  // chat has received. -----------------------------------------------------------------------
  const alreadyShown = new Set<string>();
  for (const m of seenEarlier) {
    if (m?.role !== "tool") continue;
    const st = fileStamp(textOf(m.content));
    if (st) alreadyShown.add(`${st.path}\u0000${st.sha}`);
  }
  if (alreadyShown.size) {
    for (const e of entries) {
      if (!e.resultId) continue;
      const st = fileStamp(e.text);
      if (!st || !alreadyShown.has(`${st.path}\u0000${st.sha}`)) continue;
      const head = e.text.slice(0, e.text.indexOf("\n") + 1);
      e.text = head + `[unchanged since you were shown it (SHA-256 ${st.sha.slice(0, 8)}…) — the text is already in this chat. ` +
        `Ask for a line range if you need to look at part of it again.]`;
    }
  }

  // ---- A file read or written more than once: the newest fingerprint is the truth. Sending the
  // older copy invites a stale edit from a profile that only ever saw that copy. -----------------
  const newest = new Map<string, string>();
  for (const e of entries) {
    const st = fileStamp(e.text);
    if (st) newest.set(st.path, st.sha);
  }
  for (const e of entries) {
    const st = fileStamp(e.text);
    if (!st || newest.get(st.path) === st.sha) continue;
    const head = e.text.slice(0, e.text.indexOf("\n") + 1);
    e.text = head + `[superseded: ${st.path} was written again later in this request, now ${newest.get(st.path)!.slice(0, 8)}…; that newer result is the current file. Do not use these lines.]`;
  }

  // ---- FIX 2: budget. Keep the newest results word for word, collapse older ones to a
  // read_output marker so a 30-profile catch-up cannot explode. ---------------------------------
  const resultIdx = entries.map((e, i) => (e.resultId ? i : -1)).filter((i) => i >= 0);
  let total = entries.reduce((n, e) => n + e.text.length, 0);
  if (total > DELTA_BUDGET_CHARS && resultIdx.length > DELTA_KEEP_RESULTS) {
    const collapsible = resultIdx.slice(0, resultIdx.length - DELTA_KEEP_RESULTS);
    for (const i of collapsible) {
      if (total <= DELTA_BUDGET_CHARS) break;
      const e = entries[i];
      const body = e.text.slice(e.text.indexOf("\n") + 1);
      if (body.startsWith("[Hidden to save room")) continue;
      const marker = `[Hidden to save room: an earlier result, ${body.length} characters. Call read_output with id "${e.resultId}" to see it again word for word. Run the tool again only if the content may have changed since.]`;
      total -= body.length - marker.length;
      entries[i] = { text: e.text.slice(0, e.text.indexOf("\n") + 1) + marker };
    }
  }

  // Newest results keep their full text even when huge, but each is still capped.
  const parts = entries.map((e) => {
    if (!e.resultId) return e.text;
    const nl = e.text.indexOf("\n");
    const body = e.text.slice(nl + 1);
    if (body.length <= 8000 || body.startsWith("[Hidden to save room")) return e.text;
    return e.text.slice(0, nl + 1) + body.slice(0, 8000) + `\n…[trimmed ${body.length - 8000} characters; request the action again if you need more]…`;
  });

  const toolNames = (tools || []).map((t: any) => t?.function?.name).filter(Boolean);
  parts.push("## Actions you can call now\n" + (toolNames.length ? toolNames.join(", ") : "none"));
  parts.push(formatFooter(tools));
  return parts.join("\n\n");
}

function buildWrapPrompt(messages: any[], tools: any[], wrappedAtPercent: number | null): string {
  const sys = messages.find((m: any) => m?.role === "system") || { role: "system", content: "" };
  const names = toolNameMap(messages);
  const tail = messages.filter((m: any) => m && m.role !== "system").slice(-20);
  const recap = tail.map((m: any) => {
    const text = textOf(m.content).slice(0, 600);
    return m.role === "user" ? "User: " + text : m.role === "tool" ? "Result of " + (names.get(m.tool_call_id) || "tool") + ": " + text : "You: " + text;
  }).join("\n");
  const notice = [
    "[Kairo: this conversation moved to a fresh DeepSeek chat" + (wrappedAtPercent != null ? ` because the previous one reached ${wrappedAtPercent}% of its context` : "") + ".",
    "Recall the recent context below and continue seamlessly; do not repeat completed work.]",
    "",
    "Recent context (for recall):",
    recap,
    formatFooter(tools),
  ].join("\n");
  return buildChatGPTPrompt([sys, { role: "user", content: notice }], tools);
}

/* ---------------- connection (per-chat sessions, login, thinking, wrap) ---------------- */

interface ChatState {
  sessionId: string | null;
  parentMessageId: number | null;
  sentUpTo: number;
  wrapPending: boolean;
  thinking: boolean;
}

const DEFAULT_STATE = (): ChatState => ({ sessionId: null, parentMessageId: null, sentUpTo: 0, wrapPending: false, thinking: true });

export interface DeepSeekTurnResult {
  thinking: string;
  answer: string;
  usage: number | null;
  contextPercent: number | null;
  sessionId: string;
  responseMessageId: number | null;
}

/**
 * DeepThink toggle, shared ACROSS accounts.
 *
 * It is a property of the Kairo chat, not of whichever DeepSeek account happens to serve
 * the next turn. Keeping it on the per-account ChatState made the toggle flip itself every
 * time account rotation moved the chat to another profile.
 */
const thinkingByChat = new Map<string, boolean>();
const THINKING_KEY = "kairo.deepseek.thinking";

export function setDeepSeekThinking(chatId: string, enabled: boolean): void {
  thinkingByChat.set(chatId, !!enabled);
}
export function deepSeekThinking(chatId: string): boolean {
  const v = thinkingByChat.get(chatId);
  return v === undefined ? true : v;
}
/** Restore the whole map from workspace state (once, at activate time). */
export function restoreDeepSeekThinking(saved: Record<string, boolean> | undefined): void {
  for (const [k, v] of Object.entries(saved || {})) thinkingByChat.set(k, !!v);
}
export function deepSeekThinkingSnapshot(): Record<string, boolean> {
  return Object.fromEntries(thinkingByChat);
}
export const DEEPSEEK_THINKING_KEY = THINKING_KEY;

export class DeepSeekConnection {
  private workspace?: { get<T>(key: string, dflt: T): T; update(key: string, value: unknown): Thenable<unknown> | Promise<unknown> };
  private login?: DeepSeekLogin;
  private chats = new Map<string, ChatState>();
  private fetchImpl: typeof fetch = (globalThis as any).fetch;
  minIntervalMs = 3000;
  private lastSend = 0;
  /**
   * Solved proof-of-work headers per target path. The challenge is time-scoped
   * (`expire_at`), not single-use, so one solve serves every turn until it expires.
   * Saves the 0.2-1s synchronous hash loop on all but the first turn per account.
   */
  private powCache = new Map<string, { header: string; expiresAt: number }>();
  /** Safety margin before `expire_at`: never send a header we think is about to die. */
  powSafetyMs = 15000;
  /** Local ports the "Connect DeepSeek" listener scans (the bridge posts the login here). */
  connectPorts: number[] = [8787, 8788, 8789, 8790, 8791];
  private server?: import("http").Server;
  private connectCb: ((s: { type: "listening"; port: number } | { type: "connected"; login: DeepSeekLogin } | { type: "error"; message: string }) => void) | null = null;
  private loginWaiting = false;
  lastBridgePing = 0;
  /** Account identity for multi-account routing (null = the main/primary connection). */
  accountId: string | null = null;
  /** Link wizard: when true, the login response tells the bridge to close its window after pairing. */
  autoCloseNext = false;
  /** Host hook: every login the bridge posts (any Chrome profile) lands here, with its account id. */
  /** `kairoLink` is the wizard nonce the bridge echoed back, when it sent one. */
  onLogin?: (login: DeepSeekLogin, accountId: string, meta?: { kairoLink?: string }) => void;
  /** Host hook: which account this connection speaks for (used to stamp rescue messages). */
  resolveAccountId?: () => string | null;
  fallbackQueue: { id: string; text: string; thinking: boolean; sessionId?: string | null; accountId?: string | null } | null = null;
  private pendingFallback?: { id: string; resolve: (r: { text: string; status: string; responseMessageId: number | null }) => void };
  /** Set by the host: called when a captcha rescue needs Chrome open at the chat URL. */
  onFallbackNeeded?: (sessionId: string | null) => void;

  initialize(workspace: { get<T>(key: string, dflt: T): T; update(key: string, value: unknown): Thenable<unknown> | Promise<unknown> }) {
    this.workspace = workspace;
    try {
      this.login = workspace.get<DeepSeekLogin | undefined>(LOGIN_KEY, undefined);
      const saved = workspace.get<Record<string, ChatState>>(STATE_KEY, {});
      for (const [k, v] of Object.entries(saved || {})) this.chats.set(k, { ...DEFAULT_STATE(), ...v });
    } catch { /* first run */ }
  }

  /** Test hook: inject fetch and skip persistence. */
  setFetch(fn: typeof fetch) { this.fetchImpl = fn; }

  /** Diagnostics sink for every request, stream and error (never blocks; never logs the token). */
  logger?: DeepSeekLogger;
  private log(entry: Record<string, unknown>) {
    try { this.logger?.write(entry); } catch { /* */ }
  }

  /** Set by the host: a copy of every saved login, so it can outlive this workspace's state. */
  onSavedLogin?: (login: DeepSeekLogin) => void;

  setLogin(login: DeepSeekLogin | null) {
    this.login = login ? { ...login, token: normalizeDeepSeekToken(login.token) } : undefined;
    try { this.workspace?.update(LOGIN_KEY, this.login); } catch { /* */ }
    if (this.login?.token) { try { this.onSavedLogin?.(this.login); } catch { /* mirror only */ } }
  }
  hasLogin(): boolean { return !!this.login?.token; }

  /**
   * Check whether the stored token still works, without sending any message.
   * Uses the authenticated POW-challenge endpoint: a rejected token fails with 401 here,
   * a good one returns a challenge we simply discard.
   */
  async checkLogin(signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    if (!this.hasLogin()) return { ok: false, error: "No token to check." };
    try {
      await this.post("/api/v0/chat/create_pow_challenge", { target_path: "/api/v0/chat/completion" }, signal);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err).slice(0, 300) };
    }
  }

  /** The login this connection currently sends with (pool/UI use). */
  currentLogin(): DeepSeekLogin | undefined { return this.login; }

  /** Release the local bridge server (cleanup). */
  dispose(): void { this.closeServer(); }

  /* ---------------- localhost bridge server (login handoff + Chrome rescue) ---------------- */

  isConnecting(): boolean { return this.loginWaiting; }

  /** Make sure the localhost bridge listener is up (link wizard / account pairing). */
  ensureListening(): void { this.ensureServer(); }

  startConnect(onStatus: (s: { type: "listening"; port: number } | { type: "connected"; login: DeepSeekLogin } | { type: "error"; message: string }) => void): void {
    this.stopConnect();
    this.connectCb = onStatus;
    this.loginWaiting = true;
    this.ensureServer();
  }

  stopConnect(): void {
    this.loginWaiting = false;
    this.connectCb = null;
    // Multi-account hosts (onLogin wired) keep the server so other Chrome profiles can
    // keep pairing; plain/test connections close as before.
    if (!this.pendingFallback && !this.onLogin) this.closeServer();
  }

  private closeServer(): void {
    try { this.server?.close(); } catch { /* */ }
    this.server = undefined;
  }

  private ensureServer(): void {
    if (this.server) return;
    const http = require("http") as typeof import("http");
    const attempt = (idx: number): void => {
      if (idx >= this.connectPorts.length) { this.connectCb?.({ type: "error", message: "all local ports are busy" }); return; }
      const port = this.connectPorts[idx];
      const server = http.createServer((req, res) => this.handleBridgeRequest(req, res));
      server.on("error", () => attempt(idx + 1));
      this.server = server;
      server.listen(port, "127.0.0.1", () => {
        if (this.loginWaiting) this.connectCb?.({ type: "listening", port });
      });
    };
    attempt(0);
  }

  private handleBridgeRequest(req: import("http").IncomingMessage, res: import("http").ServerResponse): void {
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
    if (!fromExtension) { res.writeHead(403, cors); res.end(JSON.stringify({ ok: false })); return; }
    this.lastBridgePing = Date.now();
    if (req.method === "GET" && url === "/kairo-deepseek-queue") {
      // Multi-account routing: a bridge only receives queue items meant for its account
      // (unrouted items match anyone, so single-profile setups keep working).
      const query = String(req.url || "").split("?")[1] || "";
      const wantAccount = new URLSearchParams(query).get("account") || "";
      const item = this.fallbackQueue && (!wantAccount || !this.fallbackQueue.accountId || this.fallbackQueue.accountId === wantAccount)
        ? this.fallbackQueue : null;
      res.writeHead(200, cors);
      res.end(JSON.stringify({ ok: true, pending: item }));
      return;
    }
    if (req.method === "POST" && url === "/kairo-deepseek-reply") {
      this.readJson(req, (body) => {
        const pend = this.pendingFallback;
        if (pend && (!body.id || body.id === pend.id)) {
          this.pendingFallback = undefined;
          this.fallbackQueue = null;
          pend.resolve({
            text: String(body.text || ""),
            status: String(body.status || "ok"),
            responseMessageId: typeof body.responseMessageId === "number" ? body.responseMessageId : null,
          });
        }
        res.writeHead(200, cors);
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === "POST" && url === "/kairo-deepseek-login") {
      if (!String(req.headers["content-type"] || "").includes("application/json")) { res.writeHead(415, cors); res.end(); return; }
      this.readJson(req, (parsed) => {
        try {
          const token = typeof parsed.token === "string" ? parsed.token
            : typeof parsed.userToken === "string" ? parsed.userToken
            : typeof parsed.store?.userToken === "string" ? parsed.store.userToken : "";
          if (!token) { res.writeHead(400, cors); res.end(JSON.stringify({ ok: false })); return; }
          const login: DeepSeekLogin = {
            token,
            deviceId: String(parsed.deviceId ?? ""),
            hifLeim: String(parsed.hifLeim ?? ""),
            shumeiDeviceId: String(parsed.shumeiDeviceId ?? ""),
            timezoneOffset: typeof parsed.timezoneOffset === "number" ? parsed.timezoneOffset : undefined,
          };
          const accountId = deepSeekAccountId(login);
          // Only refresh the default login when it IS this account — other profiles'
          // heartbeats must never flip the active account (multi-account rule).
          if (!this.accountId && !this.login) this.accountId = accountId;
          if (!this.login || this.accountId === accountId || deepSeekAccountId(this.login) === accountId) this.setLogin(login);
          this.onLogin?.(login, accountId, { kairoLink: String(parsed.kairoLink || "") });
          res.writeHead(200, cors);
          res.end(JSON.stringify({ ok: true, accountId, closeWindow: this.autoCloseNext }));
          if (this.loginWaiting) {
            this.loginWaiting = false;
            const cb = this.connectCb;
            this.connectCb = null;
            // Server stays up: other Chrome profiles keep pairing their accounts via heartbeats.
            cb?.({ type: "connected", login });
          }
        } catch {
          res.writeHead(400, cors);
          res.end(JSON.stringify({ ok: false }));
        }
      });
      return;
    }
    res.writeHead(404, cors);
    res.end();
  }

  private readJson(req: import("http").IncomingMessage, done: (body: any) => void): void {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c;
      if (body.length > 262144) { try { req.destroy(); } catch { /* */ } }
    });
    req.on("end", () => {
      let parsed: any = {};
      try { parsed = JSON.parse(body); } catch { /* */ }
      done(parsed);
    });
  }

  /**
   * Chrome rescue: queue the message for the DeepSeek bridge (which types it into the real
   * page where a captcha can be solved), and wait for the reply the bridge posts back.
   */
  async sendViaBrowser(text: string, thinking: boolean, sessionId?: string | null, timeoutMs = 240000, signal?: AbortSignal): Promise<{ text: string; status: string; responseMessageId: number | null }> {
    this.ensureServer();
    const id = `fb-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const stamp = this.accountId || (this.resolveAccountId ? this.resolveAccountId() : null);
    this.fallbackQueue = { id, text, thinking, sessionId: sessionId || null, accountId: stamp };
    return await new Promise((resolve, reject) => {
      let settled = false;
      let watchdog: any = null;
      let failFast: any = null;
      const clearTimers = () => {
        try { if (watchdog) clearInterval(watchdog); } catch { /* */ }
        try { if (failFast) clearTimeout(failFast); } catch { /* */ }
        watchdog = null; failFast = null;
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        this.pendingFallback = undefined;
        this.fallbackQueue = null;
        const e: any = new Error("The request was stopped.");
        e.name = "AbortError";
        reject(e);
      };
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const finish = (r: { text: string; status: string; responseMessageId: number | null }) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (signal) signal.removeEventListener("abort", onAbort);
        this.pendingFallback = undefined;
        this.fallbackQueue = null;
        resolve(r);
      };
      this.pendingFallback = { id, resolve: finish };
      const started = Date.now();
      watchdog = setInterval(() => {
        if (settled) { clearTimers(); return; }
        if (Date.now() - started > timeoutMs) {
          clearTimers();
          finish({ text: "", status: Date.now() - this.lastBridgePing > 30000 ? "bridge-unreachable" : "timeout", responseMessageId: null });
        }
      }, 2000);
      // No bridge contact for 30s and none arrives shortly after queueing: fail fast.
      failFast = setTimeout(() => {
        if (!settled && Date.now() - this.lastBridgePing > 30000) {
          clearTimers();
          finish({ text: "", status: "bridge-unreachable", responseMessageId: null });
        }
      }, 12000);
    });
  }

  /** DeepThink is per Kairo chat and shared by all accounts (see thinkingByChat). */
  setThinking(chatId: string, enabled: boolean) {
    this.stateFor(chatId).thinking = !!enabled;
    setDeepSeekThinking(chatId, !!enabled);
    this.persist();
  }
  thinkingFor(chatId: string): boolean {
    return thinkingByChat.has(chatId) ? deepSeekThinking(chatId) : this.stateFor(chatId).thinking;
  }

  stateFor(chatId: string): ChatState {
    let st = this.chats.get(chatId);
    if (!st) { st = DEFAULT_STATE(); this.chats.set(chatId, st); }
    return st;
  }

  private persist() {
    try {
      const obj: Record<string, ChatState> = {};
      for (const [k, v] of this.chats) obj[k] = v;
      this.workspace?.update(STATE_KEY, obj);
    } catch { /* */ }
  }

  private headers(extra: Record<string, string>): Record<string, string> {
    const l = this.login!;
    return Object.assign({
      "authorization": `Bearer ${l.token}`,
      "x-device-id": l.deviceId || "",
      "x-device-model": "",
      "x-client-bundle-id": "com.deepseek.chat",
      "x-client-platform": "web",
      "x-client-version": "2.10.2",
      "x-client-locale": "en_US",
      "x-client-timezone-offset": String(l.timezoneOffset == null ? defaultTimezoneOffset() : l.timezoneOffset),
      "x-hif-leim": l.hifLeim || "",
      "accept": "*/*",
      "origin": "https://chat.deepseek.com",
      "referer": "https://chat.deepseek.com/",
    }, extra);
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<any> {
    const res = await this.fetchImpl("https://chat.deepseek.com" + path, {
      method: "POST", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify(body || {}), signal,
    });
    const text = await res.text().catch(() => "");
    if (res.status === 401) throw new DeepSeekError("DeepSeek token expired or invalid. Run “Kairo: Set DeepSeek login” with a fresh token (bridge popup → Copy token).", 401);
    if (/40303|CHALLENGE_REQUIRED/.test(text)) throw new DeepSeekError("DeepSeek asked for a captcha. Open chat.deepseek.com in Chrome, solve it, then try again.", 40303);
    let data: any = null;
    try { data = JSON.parse(text); } catch { /* */ }
    if (!res.ok || (data && data.code)) {
      const msg = String((data && data.msg) || text.slice(0, 200));
      if (/authorization/i.test(msg) || res.status === 401) {
        // One sentence: callers add their own repair line, and a triple-instruction message is what
        // left the panel saying the same thing three times.
        throw new DeepSeekError('DeepSeek rejected this account\u2019s login (the token is no longer valid).', "AUTH");
      }
      throw new DeepSeekError(`DeepSeek refused ${path}: ${msg}`, res.status);
    }
    return data;
  }

  private async createSession(signal?: AbortSignal): Promise<string> {
    // DeepSeek sometimes answers 200 without a session: a half-created session, a shape change, or
    // a region/VPN exit. Say what it actually replied and give it one more go before failing.
    let lastShape = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const data = await this.post("/api/v0/chat_session/create", {}, signal);
      const s = data?.data?.biz_data?.chat_session ?? data?.data?.chat_session ?? data?.chat_session;
      if (s?.id) return String(s.id);
      lastShape = describeReply(data);
      this.log({ event: "deepseek_session_without_id", attempt, reply: lastShape });
      if (attempt === 1) await new Promise((r) => setTimeout(r, 400));
    }
    throw new DeepSeekError(
      `DeepSeek accepted the login but would not open a chat session (${lastShape}). ` +
      "This is almost always a VPN/proxy exit or a region block — turn the VPN off (including a browser VPN extension such as Windscribe) and press Continue. " +
      "If it still happens, open \u201cKairo: Open DeepSeek log\u201d: the raw reply is recorded there, and a fresh token from the bridge popup (Copy token \u2192 Kairo: Set DeepSeek login) is the next thing to try.",
      "BAD_SESSION");
  }

  /** Uploaded images, so a retried turn reuses the id instead of uploading the same bytes again. */
  private uploadedImages = new Map<string, string>();
  /** Per Kairo chat: hashes of images already delivered into that DeepSeek chat. */
  private imagesSent = new Map<string, Set<string>>();

  private imagesSentTo(chatId: string): Set<string> {
    let set = this.imagesSent.get(chatId);
    if (!set) { set = new Set(); this.imagesSent.set(chatId, set); }
    return set;
  }

  /**
   * Upload one image to chat.deepseek.com and return the file id that `ref_file_ids` takes.
   *
   * DeepSeek's web upload is the same shape as its other writes: a proof-of-work header for
   * `/api/v0/file/upload_file`, then one multipart POST. The id in the reply is what makes the
   * picture part of the message — there is no separate "vision" call.
   */
  private async uploadImage(file: { bytes: Buffer; name: string; mime: string }, signal?: AbortSignal): Promise<string> {
    const { createHash, randomUUID } = require("crypto") as typeof import("crypto");
    const key = createHash("sha1").update(file.bytes).update(file.mime).digest("hex");
    const cached = this.uploadedImages.get(key);
    if (cached) return cached;
    const safeName = String(file.name || "image").replace(/["\\\r\n]/g, "_").slice(0, 120) || "image";
    const boundary = "----kairo" + randomUUID().replace(/-/g, "");
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
          `Content-Type: ${file.mime}\r\n\r\n`,
      ),
      file.bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    let reason = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const pow = (await this.powHeader("/api/v0/file/upload_file", signal, attempt > 0)).header;
      const res = await this.fetchImpl("https://chat.deepseek.com/api/v0/file/upload_file", {
        method: "POST",
        headers: this.headers({ "content-type": `multipart/form-data; boundary=${boundary}`, "x-ds-pow-response": pow }),
        body: body as any,
        signal,
      });
      const text = await res.text().catch(() => "");
      if (res.ok) {
        let id = "";
        try {
          const js = JSON.parse(text);
          id = String(js?.data?.biz_data?.id || js?.data?.biz_data?.file_id || "");
        } catch { /* not JSON: reported below */ }
        if (id) {
          this.uploadedImages.set(key, id);
          this.log({ ev: "image.uploaded", name: safeName, mime: file.mime, bytes: file.bytes.length, id });
          return id;
        }
        reason = text.replace(/\s+/g, " ").slice(0, 300) || "the reply had no file id";
        break;
      }
      reason = `HTTP ${res.status}: ${text.replace(/\s+/g, " ").slice(0, 300)}`;
      if (res.status === 403 && /40301|INVALID_POW/.test(text) && attempt === 0) continue;
      break;
    }
    this.log({ ev: "image.uploadFailed", name: safeName, mime: file.mime, error: reason });
    throw new DeepSeekError(
      `DeepSeek would not take the image "${safeName}", so nothing was sent (no description was substituted). ${reason} · ` +
        "The DeepSeek log has the full reply (command palette → “Kairo: Open DeepSeek log”). Try a smaller image or a PNG/JPG, or switch to Meta AI, which also takes images.",
      "IMAGE_UPLOAD",
    );
  }

  /** DeepSeek sends expiry in seconds; tolerate ms too. Returns an absolute ms deadline. */
  private powDeadline(expireAt: unknown): number {
    const n = Number(expireAt);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 1e12 ? n : n * 1000;
  }

  /**
   * A solved POW header for `targetPath`, reusing a cached one while it is still valid.
   * Pass `force` after DeepSeek rejects a header (40301 / INVALID_POW) to mint a new one.
   */
  private async powHeader(targetPath: string, signal?: AbortSignal, force = false): Promise<{ header: string; cached: boolean }> {
    if (!force) {
      const hit = this.powCache.get(targetPath);
      if (hit && Date.now() < hit.expiresAt - this.powSafetyMs) return { header: hit.header, cached: true };
    }
    const data = await this.post("/api/v0/chat/create_pow_challenge", { target_path: targetPath }, signal);
    const ch = data?.data?.biz_data?.challenge;
    if (!ch?.challenge || !ch?.salt) throw new DeepSeekError("Bad POW challenge from DeepSeek.", "BAD_POW");
    const answer = await solvePowAsync({ salt: ch.salt, expireAt: ch.expire_at, challenge: ch.challenge, difficulty: ch.difficulty || 144000 }, signal);
    const header = buildPowResponse({ algorithm: ch.algorithm, challenge: ch.challenge, salt: ch.salt, answer, signature: ch.signature, targetPath });
    // Only cache when DeepSeek gave a usable deadline; otherwise solve as before.
    const deadline = this.powDeadline(ch.expire_at);
    if (deadline && deadline - this.powSafetyMs > Date.now()) {
      this.powCache.set(targetPath, { header, expiresAt: deadline });
    } else {
      this.powCache.delete(targetPath);
    }
    return { header, cached: false };
  }

  /**
   * One model turn. Builds the prompt (full at chat start, compact deltas afterwards, recap on
   * wrap), sends it, streams THINK/RESPONSE as they arrive, and keeps the per-chat chain.
   */
  async turn(opts: {
    chatId: string;
    messages?: any[];
    tools?: any[];
    /** Images for this turn: uploaded first, then referenced by id on the message itself. */
    files?: { bytes: Buffer; name: string; mime: string }[];
    /** Prebuilt prompt (corrections); skips prompt building and does not advance sentUpTo. */
    prompt?: string;
    thinking?: boolean;
    /** The Chrome captcha rescue: only worth it when no other profile can take the turn. */
    allowBrowserRescue?: boolean;
    signal?: AbortSignal;
    onThinking?: (delta: string) => void;
    onDelta?: (delta: string) => void;
  }): Promise<DeepSeekTurnResult> {
    if (!this.hasLogin()) {
      this.log({ ev: "turn.error", chatId: opts.chatId, code: "NO_LOGIN", error: "no login stored" });
      throw new DeepSeekError("DeepSeek is not set up. Run the command “Kairo: Set DeepSeek login” and paste your login JSON (from the DeepSeek bridge's Copy token button).", "NO_LOGIN");
    }
    const st = this.stateFor(opts.chatId);
    const messages = opts.messages || [];

    // ---- prompt ----
    let prompt: string;
    let advance = true;
    let wrappedAt: number | null = null;
    if (opts.prompt != null) {
      // A correction rides on the chat that just answered — it already holds the history.
      prompt = opts.prompt;
      advance = false;
    } else if (!st.sessionId || st.wrapPending) {
      if (st.wrapPending && st.sentUpTo > 0) {
        wrappedAt = 60;
        prompt = buildWrapPrompt(messages, opts.tools || [], wrappedAt);
      } else {
        // First contact for this profile's chat: full contract + standing team note.
        prompt = firstContactPrompt(messages, opts.tools || []);
      }
    } else if (st.sentUpTo === 0) {
      // nothing has landed yet (earlier sends were dropped) — send the full contract again
      prompt = firstContactPrompt(messages, opts.tools || []);
    } else if (needsFullPrompt(messages.length, st.sentUpTo)) {
      // Same history as the last send (a request re-sent after a failure, or one edited in place):
      // the delta would be empty, so the model would answer with nothing new in front of it.
      prompt = firstContactPrompt(messages, opts.tools || []);
    } else if (messages.length > st.sentUpTo) {
      prompt = buildDeltaPrompt(messages.slice(st.sentUpTo), opts.tools || [], toolNameMap(messages), messages.slice(0, st.sentUpTo));
    } else {
      // history was trimmed server-side unknowns: wrap safely
      wrappedAt = 60;
      st.wrapPending = true;
      prompt = buildWrapPrompt(messages, opts.tools || [], wrappedAt);
    }
    if (Buffer.byteLength(prompt, "utf8") > DS_WEB_MAX_PROMPT_BYTES) {
      this.log({ ev: "turn.promptLarge", chatId: opts.chatId, bytes: Buffer.byteLength(prompt, "utf8"), tools: Buffer.byteLength(JSON.stringify(opts.tools || []), "utf8"), messages: messages.length });
    }
    if (isHandoverPrompt(prompt)) {
      this.log({ ev: "turn.handover", chatId: opts.chatId, messages: messages.length, bytes: Buffer.byteLength(prompt, "utf8") });
    }
    const toolNames = (opts.tools || []).map((t: any) => t?.function?.name).filter(Boolean).join(",");

    // A wrap (or a first contact) opens a NEW DeepSeek chat, which has seen nothing yet. The
    // "already sent" record belongs to the old chat, so images must be allowed in again — otherwise
    // the replayed history says the picture is attached while the new chat has no picture at all.
    const newSession = !st.sessionId || st.wrapPending;
    if (newSession) this.imagesSent.delete(opts.chatId);

    // ---- images attached to this turn, uploaded before anything else ----
    // Only images this DeepSeek chat has not already been given: a tool round or a retry must not
    // post the same picture again (it would be read again and bill context). A different profile
    // keeps its own chat, so it gets its own copy of the image.
    const { createHash } = require("crypto") as typeof import("crypto");
    const imageKey = (f: { bytes: Buffer; mime: string }) => createHash("sha1").update(f.bytes).update(f.mime).digest("hex");
    const sentImages = this.imagesSentTo(opts.chatId);
    const filesToSend = (opts.files || []).filter((f) => !sentImages.has(imageKey(f))).slice(0, 4);
    const refFileIds: string[] = [];
    for (const file of filesToSend) refFileIds.push(await this.uploadImage(file, opts.signal));

    // ---- session ----
    if (newSession) {
      st.sessionId = await this.createSession(opts.signal);
      st.parentMessageId = null;
      st.wrapPending = false;
    }
    this.log({
      ev: "turn.start", chatId: opts.chatId, sessionId: st.sessionId, parent: st.parentMessageId,
      thinking: opts.thinking !== false && st.thinking !== false, promptChars: prompt.length,
      toolNames: (opts.tools || []).map((t: any) => t?.function?.name).filter(Boolean), prompt,
    });

    // ---- send (with one POW retry) ----
    let sendPrompt = prompt;
    let forceNoThink = false;
    let watchdogNote = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      const powInfo = await this.powHeader("/api/v0/chat/completion", opts.signal, attempt > 0);
      const pow = powInfo.header;
      const wait = this.lastSend + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      // A watchdog abort must look like a stalled stream to this turn, not like the user's Stop.
      const ctrl = new AbortController();
      const onOuterAbort = () => ctrl.abort();
      if (opts.signal) opts.signal.addEventListener("abort", onOuterAbort);
      const res = await this.fetchImpl("https://chat.deepseek.com/api/v0/chat/completion", {
        method: "POST",
        headers: this.headers({ "content-type": "application/json", "x-ds-pow-response": pow }),
        body: JSON.stringify({
          chat_session_id: st.sessionId,
          parent_message_id: st.parentMessageId,
          model_type: "default",
          prompt: sendPrompt,
          ref_file_ids: refFileIds,
          thinking_enabled: opts.thinking !== false && st.thinking !== false && !forceNoThink,
          search_enabled: false,
          action: null,
          preempt: false,
          shumei_device_id: this.login!.shumeiDeviceId || "",
        }),
        signal: ctrl.signal,
      });
      this.lastSend = Date.now();
      if (!res.ok) {
        const asText = await res.text().catch(() => "");
        this.log({ ev: "turn.error", chatId: opts.chatId, code: `HTTP_${res.status}`, attempt, body: asText.slice(0, 2000) });
        if (res.status === 401) throw new DeepSeekError("DeepSeek token expired or invalid. Run “Kairo: Set DeepSeek login” with a fresh token (bridge popup → Copy token).", 401);
        if (res.status === 403 && /40301|INVALID_POW/.test(asText) && attempt === 0) continue;
        if (/40303|CHALLENGE_REQUIRED/.test(asText)) throw new DeepSeekError("DeepSeek asked for a captcha. Open chat.deepseek.com in Chrome, solve it, then try again.", 40303);
        if (/frequent/i.test(asText)) throw new DeepSeekError("DeepSeek: messages too frequent. Wait a few seconds and press Continue.", 429);
        // A stored chat can die server-side: DeepSeek expires idle sessions and deletes them.
        // Retrying the same id would fail on every turn that profile ever gets, so forget it —
        // the next turn opens a fresh chat and sends the full contract. The Kairo conversation
        // is untouched, so nothing is actually lost.
        if (res.status === 404 || /session[_ ]?not[_ ]?found|session.*(expired|invalid|deleted)|chat.*not.*exist/i.test(asText)) {
          this.forgetSession(opts.chatId);
          this.log({ ev: "turn.staleSession", chatId: opts.chatId, sessionId: st.sessionId, code: "STALE_SESSION" });
          throw new DeepSeekError("That DeepSeek chat no longer exists on the server, so Kairo dropped it. Press Continue: a fresh chat is opened automatically and the conversation is resent. Nothing is lost.", "STALE_SESSION");
        }
        throw new DeepSeekError(`DeepSeek HTTP ${res.status}: ${asText.slice(0, 200)}`, res.status);
      }

      const dec = createDecoder();
      let thinking = "", answer = "", usage: number | null = null, contextPercent: number | null = null;
      let respId: number | null = null, hint = "";
      let lastThinkLen = 0, lastAnsLen = 0, eventCount = 0, statusValue = "";
      const otherFrags: string[] = [];
      const take = (evs: DSEvent[]) => {
        for (const e of evs) {
          eventCount++;
          if (e.type === "ready") respId = e.responseMessageId as number;
          if (e.type === "fragment") {
            const kind = e.kind as string, content = String(e.content || "");
            if (kind === "THINK") {
              if (content.length > lastThinkLen && opts.onThinking) opts.onThinking(content.slice(lastThinkLen));
              lastThinkLen = Math.max(lastThinkLen, content.length);
              thinking = content;
            } else if (kind === "RESPONSE") {
              if (content.length > lastAnsLen && opts.onDelta) opts.onDelta(content.slice(lastAnsLen));
              lastAnsLen = Math.max(lastAnsLen, content.length);
              answer = content;
            } else if (content) otherFrags.push(content);
          }
          if (e.type === "usage") usage = e.accumulated as number;
          if (e.type === "usageBreakdown") contextPercent = (e.contextPercent as number) ?? contextPercent;
          if (e.type === "status") statusValue = String(e.value ?? "");
          if (e.type === "event" && /frequent|rate/i.test(String(e.content || ""))) hint = String(e.content);
        }
      };
      const reader = (res as any).body.getReader();
      const td = new TextDecoder();
      // A model that thinks for minutes and never replies leaves the user staring at a spinner.
      // Silence and think-only are different failures and get different clocks.
      const startedAt = Date.now();
      let lastEventAt = startedAt;
      let timedOut = "";
      const watchdog = setInterval(() => {
        const now = Date.now();
        if (!answer && now - startedAt > THINK_ONLY_MS) { timedOut = "think-only"; try { ctrl.abort(); } catch { /* */ } }
        else if (now - lastEventAt > STALL_MS) { timedOut = "stalled"; try { ctrl.abort(); } catch { /* */ } }
      }, 3000);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const evs = dec.feed(td.decode(value, { stream: true }));
          if (evs.length) lastEventAt = Date.now();
          take(evs);
        }
        take(dec.flush());
      } catch (err: any) {
        if (opts.signal?.aborted) throw err;
        if (!timedOut) throw err;
      } finally {
        clearInterval(watchdog);
        opts.signal?.removeEventListener("abort", onOuterAbort);
      }
      if (timedOut) {
        this.log({ ev: "turn.watchdog", chatId: opts.chatId, code: timedOut.toUpperCase(), attempt, thinkChars: thinking.length, answerChars: answer.length, ms: Date.now() - startedAt });
        // One retry, same chat, thinking off, told plainly what went wrong. The thinking was the
        // problem, so it is not carried forward as if it were progress.
        if (attempt < 2) {
          forceNoThink = true;
          watchdogNote = timedOut === "think-only"
            ? "\n\n[Kairo: your last attempt spent the whole turn reasoning and never replied. Answer now in plain words. If you must look something up first, make one short tool call.]"
            : "\n\n[Kairo: the previous send stalled with no output. Reply now in plain words, briefly.]";
          sendPrompt = prompt + watchdogNote;
          continue;
        }
        throw new DeepSeekError(
          timedOut === "think-only"
            ? "DeepSeek spent the whole turn thinking and never replied — twice. Nothing was lost: press Continue to try again, or switch off DeepThink for this chat."
            : "DeepSeek's reply stream stalled with no output. Nothing was lost: press Continue to resend.",
          timedOut === "think-only" ? "THINK_TIMEOUT" : "STALLED",
        );
      }
      if (!answer && otherFrags.length) answer = otherFrags.sort((a, b) => b.length - a.length)[0];
      this.log({
        ev: "turn.stream", chatId: opts.chatId, sessionId: st.sessionId, parent: st.parentMessageId, attempt,
        promptChars: prompt.length, thinkChars: thinking.length, answerChars: answer.length,
        usage, contextPercent, respId, status: statusValue, hint, events: eventCount,
        thinkTail: thinking.slice(-300), answerHead: answer.slice(0, 300),
      });
      if (!answer && !thinking) {
        // An empty stream has two causes and they look identical. The obvious one is a pending
        // captcha. The other is our own reused POW header: some reports say DeepSeek treats a
        // challenge as single-use and answers a replay with an empty stream rather than 40301.
        // That would have been reported as a captcha the user cannot find. A fresh header is
        // ~1s, so rule that out first.
        if (powInfo.cached && attempt === 0) {
          this.log({ ev: "turn.powReplaySuspected", chatId: opts.chatId, code: "EMPTY_CACHED_POW" });
          this.powCache.delete("/api/v0/chat/completion");
          continue;
        }
        // DeepSeek silently DROPS sends while a captcha challenge is pending (empty stream).
        // Rescue: send the same message through the real Chrome page (the bridge drives it),
        // where the user can solve the captcha; the reply comes back through the bridge.
        this.log({ ev: "turn.drop", chatId: opts.chatId, code: "EMPTY", hint, events: eventCount, promptChars: prompt.length });
        // With other profiles in the rotation, a captcha is NOT worth stopping for: park this
        // account and let the next one serve the turn. Opening a Chrome window and waiting two
        // minutes for a human is only right when this is the only account there is.
        const useFallback = !!this.onFallbackNeeded && opts.prompt == null && opts.allowBrowserRescue !== false;
        if (useFallback) {
          try { this.onFallbackNeeded!(st.sessionId || null); } catch { /* */ }
          const r = await this.sendViaBrowser(prompt, opts.thinking !== false && st.thinking !== false, st.sessionId || null, 240000, opts.signal);
          if (r.status === "ok" && r.text) {
            this.log({ ev: "turn.fallbackReply", via: "chrome", responseMessageId: r.responseMessageId, text: r.text });
            answer = r.text;
            if (r.responseMessageId != null) respId = r.responseMessageId;
          } else {
            this.log({ ev: "turn.error", code: "EMPTY_STREAM", via: "rescue", fallbackStatus: r.status });
            // NOT a captcha: an empty stream is "we do not know why". Naming it a captcha parked
            // healthy profiles and told the user to solve a challenge that was never shown.
            throw new DeepSeekError(`DeepSeek dropped this send with no reply, and the Chrome rescue got none either (${r.status}). That is usually a rate limit or a pending check in that profile, not a confirmed captcha. Press Continue — nothing is lost, Kairo kept the conversation.`, "EMPTY_STREAM");
          }
        } else {
          this.log({ ev: "turn.error", code: "EMPTY_STREAM", hint, events: eventCount });
          throw new DeepSeekError(hint
            ? `${hint} (wait a few seconds, then press Continue)`
            : "DeepSeek dropped this send with no reply. Nothing was lost — Kairo kept the conversation and will resend. If it keeps happening, open chat.deepseek.com in that Chrome profile: if it asks for a check, solve it there, then press Continue. Details: “Kairo: Open DeepSeek log”.", "EMPTY_STREAM");
        }
      }

      // Only advance the chain when the reply actually landed — a dropped send must stay
      // in the delta so Continue resends it (never silently lose messages again).
      if (respId != null) st.parentMessageId = respId;
      if (advance && (answer || thinking) && !watchdogNote.trim()) {
        st.sentUpTo = messages.length;
      }
      // 60% of the context on THIS profile's chat: the next turn opens a fresh chat and
      // overwrites the stored session id, so a dead chat is never reopened.
      if (contextPercent != null && contextPercent >= 60) st.wrapPending = true;
      // The message landed: these images are now in this chat and never need sending again.
      for (const file of filesToSend) sentImages.add(imageKey(file));
      this.persist();
      this.log({ ev: "turn.end", chatId: opts.chatId, sessionId: st.sessionId, responseMessageId: respId, wrapPending: st.wrapPending, thinking, answer, usage, contextPercent });
      // The session block above guarantees an id (it is created when missing).
      return { thinking, answer, usage, contextPercent, sessionId: st.sessionId!, responseMessageId: respId };
    }
    throw new DeepSeekError("DeepSeek POW retry exhausted.", "POW");
  }

  /**
   * Throw away a chat that no longer exists server-side. The next turn takes the
   * `!sessionId` branch: new chat, full contract, briefing included.
   */
  /** Drop everything about a deleted chat (its session id, sent-image record and thinking flag). */
  forgetChat(chatId: string): void {
    this.chats.delete(chatId);
    this.imagesSent.delete(chatId);
    thinkingByChat.delete(chatId);
  }

  forgetSession(chatId: string): void {
    const st = this.stateFor(chatId);
    st.sessionId = null;
    st.parentMessageId = null;
    st.sentUpTo = 0;
    st.wrapPending = false;
    // The chat that held the images is gone, so forget that they were delivered: the next turn
    // that carries them must attach them again rather than assume they are still in context.
    this.imagesSent.delete(chatId);
    this.persist();
  }

  /** Start a fresh DeepSeek chat for this Kairo chat (the old conversation stays on the server). */
  async fresh(chatId: string, signal?: AbortSignal): Promise<string> {
    const st = this.stateFor(chatId);
    st.sessionId = await this.createSession(signal);
    st.parentMessageId = null;
    st.sentUpTo = 0;
    st.wrapPending = false;
    this.persist();
    return st.sessionId;
  }
}

export const deepseekConnection = new DeepSeekConnection();
