import { createHash } from "crypto";
import type { ChatMessage } from "../shared/protocol";
import { transcriptText } from "../store/archiveStore";

export interface RequestSummary { detail: string; short: string; by?: string }

/**
 * Model-written summaries of finished requests (the gateway's Groq models). A request is
 * summarized once, shortly before it leaves the "word for word" window, so the summary is ready
 * when it is archived. Calls run one at a time (Groq's per-minute limits); results are cached by
 * the request's content, so a request that changed (e.g. continued) is summarized again.
 */
export class RequestSummaries {
  private done = new Map<string, RequestSummary>();
  private pending = new Map<string, Promise<RequestSummary | null>>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly summarize: (transcript: string) => Promise<{ detail: string; short: string; model?: string } | null>) {}

  static key(messages: ChatMessage[]): string {
    return createHash("sha1").update(JSON.stringify(messages)).digest("hex");
  }

  /** The summary if it is ready (no waiting). */
  ready(messages: ChatMessage[]): RequestSummary | null {
    return this.done.get(RequestSummaries.key(messages)) ?? null;
  }

  /** Start (or join) summarizing a request; resolves with null when no model could do it. */
  start(messages: ChatMessage[]): Promise<RequestSummary | null> {
    const key = RequestSummaries.key(messages);
    const have = this.done.get(key);
    if (have) return Promise.resolve(have);
    const running = this.pending.get(key);
    if (running) return running;
    const transcript = transcriptText(messages);
    const job = this.chain.then(async () => {
      const r = await this.summarize(transcript).catch(() => null);
      if (!r) return null;
      const sum: RequestSummary = { detail: r.detail.trim(), short: r.short.trim(), ...(r.model ? { by: r.model } : {}) };
      this.done.set(key, sum);
      while (this.done.size > 60) this.done.delete(this.done.keys().next().value as string);
      return sum;
    }).finally(() => this.pending.delete(key));
    this.chain = job.catch(() => null);
    this.pending.set(key, job);
    return job;
  }

  /** Start (or join) and wait at most `ms`; null when it is not ready by then (it keeps running). */
  async wait(messages: ChatMessage[], ms: number): Promise<RequestSummary | null> {
    const job = this.start(messages);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    try { return await Promise.race([job, timeout]); } finally { if (timer) clearTimeout(timer); }
  }
}
