import { AnonMetaChat, anonFailureKind, type MetaAnonClient } from "../meta-anon";
import { MetaChatProvider } from "./meta-chat-provider";

export { joinCandidates, joinCut, MetaChatProvider } from "./meta-chat-provider";
export type { MetaChatConfig } from "./meta-chat-provider";
export { closeTruncatedJson, isCutOffJson, repairJsonText } from "../meta-anon";

/**
 * Meta AI, anonymously — no Chrome, no account, no cookie, nothing to get rate limited by
 * account. Shares every transport-level fix (JSON repair, tail restore, continuation stitching,
 * chunked long files, one conversation per chat) with the logged-in model below it.
 */
export class MetaAnonProvider extends MetaChatProvider {
  constructor(makeClient: () => MetaAnonClient = () => new AnonMetaChat()) {
    super({
      backend: "meta_anon",
      label: "Meta AI · anonymous",
      modelName: "Meta AI (anonymous)",
      where: "Meta AI (anonymous)",
      makeClient,
    });
  }
}

/**
 * One real short turn through the SAME code a normal message uses — not the bare transport probe.
 *
 * This answers the next question after "is meta.ai reachable?": if a one-line turn reaches the model
 * but a real turn is refused, the difference is the prompt Kairo builds (its contract and its tool
 * list), not the pipe. `tools` lets the caller test both: a short turn with no tools, then the same
 * short turn carrying the full tool list a real turn carries.
 */
export async function probeAnonTurn(opts: { tools?: unknown[]; timeoutMs?: number; makeClient?: () => MetaAnonClient } = {}): Promise<{ ok: boolean; detail: string; kind: string }> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const p = opts.makeClient ? new MetaAnonProvider(opts.makeClient) : new MetaAnonProvider();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  (timer as any)?.unref?.();
  const started = Date.now();
  const toolCount = Array.isArray(opts.tools) ? opts.tools.length : 0;
  const label = toolCount ? `with ${toolCount} tools` : "no tools";
  try {
    const res = await p.chat({
      model: "META_ANON",
      stream: true,
      gateway_meta_chat_id: "__kairo_probe_short__",
      messages: [{ role: "user", content: 'Say OK. Answer with exactly {"status":"complete","answer":"OK"} and nothing else.' }],
      tools: (opts.tools || []) as any,
    } as any, { onDelta: () => {}, onRoute: () => {}, onChatGPTCorrection: () => {} } as any, ctl.signal);
    const text = String(res?.content || "").replace(/\s+/g, " ").trim().slice(0, 120);
    return { ok: true, kind: "ok", detail: `${label}: answer in ${Date.now() - started} ms · ${JSON.stringify(text)}` };
  } catch (err: any) {
    if (ctl.signal.aborted) return { ok: false, kind: "timeout", detail: `${label}: no answer within ${Math.round(timeoutMs / 1000)} s.` };
    const raw = String(err?.message || err || "");
    // The model answered in prose instead of Kairo's JSON shape: the path works, the shape did not.
    if (/unusable reply/i.test(raw)) return { ok: true, kind: "ok_unparsed", detail: `${label}: reached the model, but the reply was not in Kairo's JSON shape — ${raw.slice(0, 240)}` };
    return { ok: false, kind: anonFailureKind(raw), detail: `${label}: ${raw.slice(0, 300)}` };
  } finally {
    clearTimeout(timer);
  }
}
