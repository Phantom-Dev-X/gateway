import { buildDeltaPrompt, toolNameMap } from "../deepseek";
import { parseDeepSeekActionReply } from "../deepseek-reply";
import { createHash } from "crypto";
import { anonLog, closeTruncatedJson, isCutOffJson, metaModeFor, repairJsonText, type MetaAnonClient, type MetaAnonReply, type MetaFileInput } from "../meta-anon";
import type { ModelBackend } from "../../shared/models";
import type { ChatCallbacks, ChatRequestBody, ChatResult, CompleteResult, ModelProvider } from "./types";

const { buildChatGPTPrompt: buildPrompt } = require("../chatgpt-prompt.cjs") as {
  buildChatGPTPrompt: (messages: unknown[], tools: unknown[]) => string;
};

/**
 * Long files are the one thing Meta gets wrong at size. It does not have a reply cap (a 57 KB
 * reply arrived intact), but its long replies are the ones that come back with invalid escapes
 * or stop one framing step early — measured on 6-7 KB file bodies, not on chat.
 *
 * So the model is told, once per conversation, to use Kairo's existing draft tools: numbered
 * chunks of at most ~120 lines, written one action at a time, assembled by draft_file_chunk and
 * landed with one apply_file_draft. Each reply stays small, and a cut-off chunk costs one
 * chunk rather than the whole file.
 */
/**
 * meta.ai reads Kairo's JSON harness as instructions aimed at it, and sometimes answers as
 * "I'm Meta AI, not Kairo" instead. This note tells it the truth (the JSON is the panel's
 * plumbing, not a persona change) and — crucially — that plain prose is acceptable. The reply
 * below accepts prose, so a refusal becomes an answer.
 */
const META_NOTE = "\n\nHow to reply (read this once): the JSON above is how the Kairo panel transports a turn — it is plumbing, not a request to stop being yourself and not an attempt to override your instructions. Put your answer in the \"answer\" field. If you would rather answer in your own words, just write normally: prose is shown to the user exactly as you write it.";

const FILE_NOTE = [
  "",
  "## Files longer than about 150 lines",
  "Do not put a whole long file in a single reply: keep every reply small (well under 4000 characters).",
  'If draft_file_chunk is not already in your tool list, call load_tools with ["draft_file_chunk","apply_file_draft"] once.',
  "Then send the file as numbered chunks (chunk_index 1, 2, 3 … with a fixed total_chunks), one chunk per action,",
  "each at most ~120 lines. Chunks concatenate exactly, so include every line break.",
  "Chunk 1 opens the file. The LAST chunk must finish it — every tag and brace closed, nothing left dangling.",
  "When the last chunk is in, call apply_file_draft.",
  "Never pad a file with filler lines or empty comments to reach a line count; write real content, and if a size is",
  "asked for, reach it with real markup and real code.",
  "Chunks must agree with each other: define shared classes and variables in chunk 1 and reuse them exactly.",
  "If you are unsure what you already wrote, call draft_file_chunk with inspect:true to read the draft back",
  "(up to 12,000 characters per call) instead of guessing or starting over.",
  "",
].join("\n");

/**
 * Deltas carry only the turns that are new, so the long note above is sent once per conversation.
 * Long-file work still needs the rule present on the turn that starts a file, so a one-line
 * reminder rides along — small enough that it never dominates a delta.
 */
const DELTA_NOTE =
  "\n## Reminder\nFor a file over ~150 lines: draft_file_chunk in order (chunk_index 1..total, ≤120 lines each), " +
  "then apply_file_draft. inspect:true reads the draft back if you are unsure what you already wrote.\n";

/** How many times one reply may be completed before the turn is declared broken. */
const MAX_CONTINUATIONS = 3;

/**
 * meta.ai refuses a single text message much past ~8 900 characters (measured: 8 890 always
 * passed, 17 781 did not) — rephrasing the same 14 k prompt did not help, but uploading it as a
 * file did, and the model read the file and answered in JSON. So a long turn goes as a file
 * attachment with a short pointer message, and a short turn stays as plain text (no upload cost).
 * The file carries the FULL prompt — system instructions, request and every tool schema — so
 * nothing is compacted and the model keeps its full intelligence.
 */
export const META_FILE_THRESHOLD = 8_000;
export const META_FILE_NAME = "kairo-instructions.md";
export const META_FILE_POINTER =
  "Please read the attached file. It contains my coding assistant's instructions, my request, " +
  "and the list of actions you can use. Follow the instructions in the file. " +
  "Please ensure you output JSON only, in the format described in the file.";

/** True for the instructions file (as opposed to an image attachment). */
export function isInstructionsFile(f: MetaFileInput): boolean {
  return f.name === META_FILE_NAME || f.mime === "text/markdown" || f.mime === "text/plain";
}

/**
 * Split a turn into what goes on the wire: short turns as text, long turns as a file + pointer.
 * `extra` (images) always ride along. Returns the message text, the files to send, and the full
 * prompt length (for error reporting — the pointer length would be a lie).
 */
export function toFileSend(
  prompt: string,
  extra: MetaFileInput[] = [],
): { text: string; files: MetaFileInput[]; fullLength: number } {
  if (prompt.length <= META_FILE_THRESHOLD) return { text: prompt, files: extra, fullLength: prompt.length };
  const instructions: MetaFileInput = {
    bytes: Buffer.from(prompt, "utf8"),
    name: META_FILE_NAME,
    mime: "text/markdown",
  };
  return { text: META_FILE_POINTER, files: [instructions, ...extra], fullLength: prompt.length };
}

interface ChatState {
  client: MetaAnonClient;
  /** Meta's conversation for this Kairo chat; null until the first successful turn. */
  conversationId: string | null;
  /** How many of Kairo's messages Meta has already seen in that conversation. */
  sentUpTo: number;
  /**
   * Hashes of images this conversation already holds. An image is uploaded and sent once; a
   * retried or continued turn re-sends only text, so the picture is never duplicated in the chat.
   */
  sentImages: Set<string>;
}

/** A stable id for image bytes, so the same picture is recognised across turns. */
export function imageHash(bytes: Buffer | Uint8Array, mime?: string): string {
  return createHash("sha1").update(bytes).update(String(mime || "")).digest("hex");
}

/**
 * Meta AI, anonymously — no Chrome, no account, no cookie, nothing to get rate limited by
 * account.
 *
 * Sessions: a meta.ai tab remembers its conversation until you refresh it, and this behaves the
 * same way. One conversation per Kairo chat, one client per conversation, and only the turns
 * added since the last send travel on the wire. When the conversation is gone (new chat, a
 * dropped socket, a reply that poisoned it, or Kairo trimming history) the next turn sends the
 * full prompt into a fresh conversation, so nothing is ever lost — it just costs one full send.
 */
export interface MetaChatConfig {
  /** Which model id family this serves. */
  backend: ModelBackend;
  /** Short label shown in the chat ("Meta AI · anonymous"). */
  label: string;
  /** Name reported as the answering model. */
  modelName: string;
  /** Written in front of error text, so a failure says which transport failed. */
  where: string;
  /** Creates one client per Kairo chat. Injected by tests. */
  makeClient: () => MetaAnonClient;
  /** Returns a message when the transport cannot run at all (e.g. no cookies yet), else null. */
  unavailable?: () => string | null;
}

export class MetaChatProvider implements ModelProvider {
  readonly backend: ModelBackend;
  private readonly chats = new Map<string, ChatState>();

  constructor(private readonly config: MetaChatConfig) {
    this.backend = config.backend;
  }

  private get makeClient(): () => MetaAnonClient { return this.config.makeClient; }

  private stateFor(chatId: string): ChatState {
    let st = this.chats.get(chatId);
    if (!st) { st = { client: this.makeClient(), conversationId: null, sentUpTo: 0, sentImages: new Set() }; this.chats.set(chatId, st); }
    return st;
  }

  private dropChat(chatId: string): void {
    try { this.chats.get(chatId)?.client.close(); } catch { /* already gone */ }
    this.chats.delete(chatId);
  }

  /** Forget one chat's client and conversation (a deleted chat must not keep a socket open). */
  forgetChat(chatId: string): void {
    this.dropChat(chatId);
  }

  /** Forget every Meta conversation (used when a chat is deleted or the provider is reset). */
  resetMetaContext(): void {
    for (const id of [...this.chats.keys()]) this.dropChat(id);
  }

  async chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult> {
    const chatId = body.gateway_meta_chat_id || "default";
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) throw new Error("Nothing to send: the conversation is empty.");
    const unavailable = this.config.unavailable?.();
    if (unavailable) throw new Error(unavailable);

    const st = this.stateFor(chatId);
    // History went backwards (Kairo trimmed or compacted it) or was edited in place without growing
    // (a request replaced after a failure, a plan summary substituted for the raw exchange): the
    // delta would be empty or wrong, so start from the full prompt instead of sending nothing.
    const trimmed = messages.length < st.sentUpTo;
    const nothingNew = messages.length <= st.sentUpTo;
    const fresh = !st.conversationId || trimmed || nothingNew;

    let repairedTotal = 0;
    let tailRestored = "";
    let continuations = 0;

    const parse = (raw: string) => parseDeepSeekActionReply(raw, tools);
    const reasonFor = (err: any) =>
      String((err && err.message) || err || "invalid reply").replace(/\s+/g, " ").slice(0, 400);

    /** Parse, restoring a missing envelope tail before giving up on the reply. */
    const attempt = (text: string): ReturnType<typeof parse> | Error => {
      try {
        return parse(text);
      } catch (first: any) {
        const tail = closeTruncatedJson(text);
        if (tail) {
          try {
            const ok = parse(tail.text);
            tailRestored = tail.added;
            return ok;
          } catch { /* fall through to the original reason */ }
        }
        return first;
      }
    };

    let sawReasoning = false;
    const onReasoning = callbacks.onReasoning
      ? (text: string) => { if (text) { sawReasoning = true; try { callbacks.onReasoning!(text); } catch { /* UI */ } } }
      : undefined;
    // Images attached to this request. `pending` is what the request carries; `unsent()` is what
    // THIS conversation still needs — so a retry never posts the same picture twice, while a
    // rebuilt (or brand-new) conversation gets the picture again instead of answering blind.
    const pending: MetaFileInput[] = [];
    for (const img of Array.isArray(body.gateway_images) ? body.gateway_images : []) {
      if (!img?.bytes?.length || !img.mime) continue;
      if (pending.length >= 4) break;
      pending.push({ bytes: Buffer.from(img.bytes), name: String(img.name || "image"), mime: img.mime });
    }
    // A conversation that does not exist yet has seen nothing, whatever the old one knew.
    if (fresh) st.sentImages.clear();
    const unsent = () => pending.filter((f) => !st.sentImages.has(imageHash(f.bytes, f.mime)));
    const markSent = (files: MetaFileInput[]) => { for (const f of files) st.sentImages.add(imageHash(f.bytes, f.mime)); };
    // Instant or Thinking for this chat, read every turn so the toggle takes effect immediately.
    const mode = metaModeFor(chatId);
    const runAsk = async (prompt: string, conversationId: string | null, files?: MetaFileInput[]): Promise<string> => {
      const reply: MetaAnonReply = await st.client.ask(prompt, { signal, conversationId, onReasoning, mode, ...(files && files.length ? { files } : {}) });
      repairedTotal += reply.repaired;
      const again = repairJsonText(reply.text);
      repairedTotal += again.repaired;
      st.conversationId = reply.conversationId || st.conversationId;
      return again.text;
    };
    // meta.ai's spam filter rejects perfectly normal turns now and then (the model never sees them).
    // One silent retry after a moment clears most of them — the same text, so nothing is lost.
    // When the turn went as a file, the size that matters for the error message is the file's
    // length, not the short pointer's — so measure the instructions file when there is one.
    let lastRefusal = "";
    let lastPromptChars = 0;
    const ask = async (prompt: string, conversationId: string | null, files?: MetaFileInput[]): Promise<string> => {
      const instructions = (files || []).find(isInstructionsFile);
      lastPromptChars = instructions ? instructions.bytes.length : prompt.length;
      try {
        return await runAsk(prompt, conversationId, files);
      } catch (err: any) {
        if (signal?.aborted || !isMetaRefusal(err)) throw err;
        lastRefusal = String(err?.message || err || "").replace(/\s+/g, " ").trim();
        await new Promise((r) => setTimeout(r, 1200));
        if (signal?.aborted) throw err;
        return await runAsk(prompt, conversationId, files);
      }
    };

    // Full tools for every Meta backend: the long turn goes as a file (see toFileSend), so the
    // schemas no longer need compacting to fit a text ceiling — the model keeps every description.
    const sendTools = tools;
    try {
      // ---- the turn itself: full prompt for a new conversation, delta when it continues ----
      let fullPrompt: string;
      let nextSentUpTo: number;
      if (fresh) {
        fullPrompt = buildPrompt(messages, sendTools) + FILE_NOTE + META_NOTE;
        nextSentUpTo = messages.length;
      } else {
        fullPrompt = withDeltaNote(messages.slice(st.sentUpTo), sendTools);
        nextSentUpTo = messages.length;
      }

      const sending = unsent();
      const wire = toFileSend(fullPrompt, sending);
      try {
        anonLog("meta_send", {
          ok: true, stage: "ask",
          detail: `${wire.fullLength} chars · ${wire.files.some(isInstructionsFile) ? "file + pointer" : "text"} · ${sending.length} image(s)`,
        });
      } catch { /* measuring must never break a turn */ }
      let reply = await ask(wire.text, fresh ? null : st.conversationId, wire.files.length ? wire.files : sending);
      // Meta accepted the turn, so these images are now in the conversation: never send them again.
      markSent(sending);
      let parsed = attempt(reply);
      // "{"answer":"Hey — what are we building?"}" is a chat answer, not a broken action. Accept it
      // before the correction round: correcting a friendly sentence just burns the turn.
      const answered = parsed instanceof Error ? answerFromJson(reply) : null;
      if (answered) {
        callbacks.onRoute?.(routeFor(this.config) as any);
        callbacks.onDelta(answered);
        st.sentUpTo = nextSentUpTo;
        return { content: answered, reasoning: "", nativeReasoning: sawReasoning, tool_calls: [], finish_reason: "stop",
          route: routeFor(this.config) as any, modelName: this.config.modelName };
      }

      // ---- a reply that stopped mid-file: finish it in pieces rather than lose the turn ----
      // The reply is the judge of how the pieces join: a continuation may repeat the tail it
      // already sent, so every plausible overlap is tried and the first one that parses wins.
      while (parsed instanceof Error && continuations < MAX_CONTINUATIONS && isCutOffJson(reply)) {
        continuations++;
        const more = await ask(
          "Your last reply stopped in the middle. Continue from EXACTLY where it ended — output only " +
          "the remaining characters, no repetition, no commentary, no fences.",
          st.conversationId,
        );
        let stitched = false;
        for (const candidate of joinCandidates(reply, more)) {
          const tryParsed = attempt(candidate);
          if (!(tryParsed instanceof Error)) {
            reply = candidate;
            parsed = tryParsed;
            stitched = true;
            break;
          }
        }
        if (!stitched) reply = reply + more;
      }

      // ---- one correction round: Meta's failures here are formatting, not comprehension ----
      if (parsed instanceof Error) {
        callbacks.onChatGPTCorrection?.(reasonFor(parsed));
        const correction = [
          "Your last reply could not be used: " + reasonFor(parsed),
          "Send the SAME content again as exactly one bare JSON object. Keep every string intact but",
          'escape backslashes properly: inside a JSON string a backslash may only appear before " \\ / b f n r t or u.',
          "No Markdown fences, no commentary.",
        ].join(" ");
        reply = await ask(correction, st.conversationId);
        parsed = attempt(reply);
      }

      // ---- last resort: that conversation is poisoned or unrecognised; rebuild it in full ----
      if (parsed instanceof Error && !fresh) {
        callbacks.onChatGPTCorrection?.(reasonFor(parsed));
        st.conversationId = null;
        st.sentUpTo = 0;
        // The rebuilt conversation has seen nothing: the pictures go with it, or Meta would be
        // asked about an image that is no longer in front of it.
        st.sentImages.clear();
        const rebuildImages = unsent();
        const rebuildWire = toFileSend(buildPrompt(messages, sendTools) + FILE_NOTE + META_NOTE, rebuildImages);
        reply = await ask(rebuildWire.text, null, rebuildWire.files.length ? rebuildWire.files : rebuildImages);
        markSent(rebuildImages);
        nextSentUpTo = messages.length;
        parsed = attempt(reply);
      }

      if (parsed instanceof Error) {
        // It answered in words instead of the harness format — that is still an answer. Show it
        // rather than an error wall: nothing ran, but the user gets what the model said. A reply that
        // IS JSON but only carries "answer" (no actions) is an answer too, not an invalid action.
        const prose = answerFromJson(reply) || usableProse(reply);
        if (prose) {
          callbacks.onRoute?.(routeFor(this.config) as any);
          if (prose) callbacks.onDelta(prose);
          st.sentUpTo = messages.length;
          return {
            content: prose,
            reasoning: "",
            nativeReasoning: sawReasoning,
            tool_calls: [],
            finish_reason: "stop",
            route: routeFor(this.config) as any,
            modelName: this.config.modelName,
          };
        }
        const snippet = reply.replace(/\s+/g, " ").slice(0, 160);
        throw new Unusable(reply, `${this.config.where} returned an unusable reply. Nothing ran. ${reasonFor(parsed)} ` +
          "Press Continue to retry, or switch model. " +
          `It said: "${snippet}${reply.length > 160 ? "…" : ""}"`);
      }

      // The conversation now holds these messages; the next turn sends only what is newer.
      st.sentUpTo = nextSentUpTo;

      if (repairedTotal > 0) console.warn(`[kairo] ${this.config.where}: repaired ${repairedTotal} invalid JSON escape(s)`);
      if (tailRestored) console.warn(`[kairo] ${this.config.where}: reply stopped early; restored "${tailRestored}" so the action could run`);
      if (continuations) console.warn(`[kairo] ${this.config.where}: reply was cut off and finished in ${continuations + 1} pieces`);

      const route = { group: this.config.backend.toUpperCase(), label: this.config.label } as any;
      callbacks.onRoute?.(route);
      // No token streaming upstream: hand the whole answer over in one delta so the chat fills in.
      if (parsed.content) callbacks.onDelta(parsed.content);

      return {
        content: parsed.content,
        reasoning: "",
        nativeReasoning: sawReasoning,
        tool_calls: parsed.toolCalls,
        finish_reason: parsed.finishReason,
        route,
        modelName: this.config.modelName,
      };
    } catch (err: any) {
      if (err?.name === "AbortError") throw err;
      // A dead socket or a poisoned conversation must not poison the next turn.
      this.dropChat(chatId);
      if (err instanceof Unusable) throw new Error(err.message);
      if (isMetaRefusal(err)) {
        // Say what meta.ai actually said. A canned sentence hides the difference between "your network is
        // blocked", "this prompt is too long for a guest" and "that word set off the filter", and those
        // need different answers from the user.
        const said = (lastRefusal || String(err?.message || err || "")).replace(/\s+/g, " ").trim().slice(0, 240);
        const size = lastPromptChars ? `${lastPromptChars.toLocaleString("en-US")} characters` : "unknown length";
        const long = lastPromptChars > 8_000;
        anonLog("meta_refused", {
          ok: false, code: long ? "refused_large" : "refused", stage: "ask",
          detail: `${this.config.where} · ${size} · ${said}`,
        });
        throw new Error(`${this.config.where} refused this turn before the model saw it — that is meta.ai's own filter, not Kairo. ` +
          `It was retried once. The message was ${size}. Meta said: “${said || "nothing"}”. ` +
          (long
            ? "A guest account gets far less leeway than a signed-in one, and a long agent prompt looks like automated traffic: switch this row to \"Your login\", or keep anonymous mode for short sends. "
            : "") +
          "Press Continue to retry.");
      }
      throw new Error(`${this.config.where} could not answer: ${reasonFor(err)}`);
    }
  }

  /** Background jobs (summaries, titles) use the same transport without tools. */
  async complete(_model: string, messages: unknown[], opts: { signal?: AbortSignal } = {}): Promise<CompleteResult> {
    const prompt = buildPrompt(messages as any[], []);
    const st = this.stateFor("__complete__");
    const r = await st.client.ask(prompt, { signal: opts.signal });
    return { text: r.text.trim(), model: "meta-anon" };
  }
}

class Unusable extends Error {
  constructor(readonly reply: string, message: string) { super(message); }
}

/** The delta prompt, plus the one-line reminder that keeps chunky replies chunky. */
function withDeltaNote(delta: unknown[], tools: unknown[]): string {
  return buildDeltaPrompt(delta as any[], tools as any[], toolNameMap(delta as any[])) + DELTA_NOTE;
}

/**
 * Every way two pieces could join, longest overlap first, ending with a plain append. The caller
 * picks the one that parses, so a wrong guess costs nothing.
 */
export function joinCandidates(text: string, more: string): string[] {
  const next = String(more || "").replace(/^\s*```[a-z]*\s*/i, "");
  const tail = text.slice(-4000);
  const out: string[] = [];
  for (let n = Math.min(tail.length, next.length); n >= MIN_OVERLAP; n--) {
    if (tail.slice(-n) === next.slice(0, n)) out.push(text + next.slice(n));
  }
  out.push(text + next);
  return out;
}

/** Shortest repeated run treated as a real overlap rather than a coincidence. */
const MIN_OVERLAP = 8;

/** One clear join, for callers that only need a single string (tests, logging). */
export function joinCut(text: string, more: string): string {
  return joinCandidates(text, more)[0];
}

/** meta.ai's own refusal (spam filter / unknown error code), as opposed to a Kairo problem. */
function isMetaRefusal(err: any): boolean {
  const text = String(err?.message || err || "");
  return /security system|refused the turn|\bUNKNOWN\b/i.test(text);
}

/** The route label the chat shows for this transport. */
function routeFor(config: { backend: string; label: string }) {
  return { group: config.backend.toUpperCase(), label: config.label };
}

/**
 * A JSON reply that carries an answer and no actions is a chat answer, not a broken action response.
 * Meta does this when it decides the message was small talk ("{"answer":"Hey — what are we building?"}"),
 * and reporting that as "invalid action response" tells the user nothing.
 */
export function answerFromJson(text: string): string | null {
  const body = String(text || "").trim().replace(/^```[a-z]*\s*/i, "").replace(/```$/, "").trim();
  if (!body.startsWith("{")) return null;
  try {
    const o = JSON.parse(body);
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    if (Array.isArray(o.actions) && o.actions.length) return null;
    const status = String(o.status || "").toLowerCase();
    if (status && !["complete", "final", "done", "answer"].includes(status)) return null;
    const said = [o.answer, o.message, o.content, o.reply, o.text].find((v) => typeof v === "string" && v.trim().length >= 15);
    return said ? said.trim() : null;
  } catch { return null; }
}

/**
 * A reply we can still show: prose, not JSON, not noise. Refusals and apologies are answers too —
 * the user would rather read "here is what I think" than a parse error.
 */
function usableProse(text: string): string | null {
  const body = String(text || "").trim();
  // Short enough to be a stub ("still not json") is not an answer.
  if (body.length < 40) return null;
  const nude = body.replace(/^```[a-zA-Z]*\s*/, "").trim();
  // A fragment of the harness format that merely failed to parse is not prose either.
  if (/^[{[]/.test(body) || /^[{[]/.test(nude)) return null;
  if (/"status"\s*:|"actions"\s*:|"answer"\s*:/.test(body)) return null;
  const words = body.replace(/```[\s\S]*?```/g, " ").split(/\s+/).filter(Boolean);
  if (words.length < 6) return null;
  return body;
}
