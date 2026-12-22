import { deepseekConnection, type DeepSeekConnection, type DeepSeekTurnResult } from "../deepseek";
import { deepseekRotator, DeepSeekRotator } from "../deepseek-rotation";
import { parseDeepSeekActionReply } from "../deepseek-reply";
import type { ChatCallbacks, ChatRequestBody, ChatResult, ModelProvider } from "./types";

/**
 * DeepSeek as an account-rotating API. Each Chrome profile keeps its own DeepSeek chat
 * for each Kairo conversation and receives only what is new since it last saw that chat.
 *
 * Turns go round-robin across the linked profiles — profile 1, then 2, then 3, back to 1.
 * Because each profile owns its chat, a turn returns to the chat that profile was already
 * using and sends only the turns added since (see `buildDeltaPrompt`). When that chat
 * reaches 60% of its context the next turn opens a fresh one and overwrites the stored id.
 *
 * Rotation exists because an agent loops read → write → read from one account, which
 * DeepSeek treats as message automation and answers by invalidating the token. Spreading
 * turns keeps each account's rate low.
 *
 * The reply must still be one JSON object (status/answer or status/message/actions);
 * it is validated here before anything runs.
 */
export class DeepSeekProvider implements ModelProvider {
  readonly backend = "deepseek" as const;

  /** Accounts capable of serving a turn right now, in ring order. */
  private candidates(exclude: ReadonlySet<string>): { conn: DeepSeekConnection; label: string; accountId: string | null }[] {
    const out: { conn: DeepSeekConnection; label: string; accountId: string | null }[] = [];
    const first = deepseekRotator.pick(exclude);
    if (!first) return out;
    out.push({ conn: first.conn, label: first.label, accountId: first.accountId });
    return out;
  }

  /** Healthy, not-parked profiles this turn has not tried yet. */
  private remainingHealthy(tried: ReadonlySet<string>): number {
    try {
      return deepseekRotator.snapshot().filter((a) => !a.blocked && !tried.has(a.accountId)).length;
    } catch { return 0; }
  }

  private hasPool(): boolean {
    try { return deepseekRotator.snapshot().length > 0; } catch { return false; }
  }

  async chat(body: ChatRequestBody, callbacks: ChatCallbacks, signal?: AbortSignal): Promise<ChatResult> {
    const { onDelta, onReasoning, onRoute, onChatGPTCorrection } = callbacks;
    const chatId = body.gateway_meta_chat_id || "";
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const thinking = deepseekConnection.thinkingFor(chatId);
    // Images the loop attached to this request, for this turn only (the connection drops any
    // this DeepSeek chat already holds).
    const images = Array.isArray(body.gateway_images)
      ? body.gateway_images.filter((i) => i?.bytes?.length && i.mime).map((i) => ({ bytes: Buffer.from(i.bytes), name: String(i.name || "image"), mime: i.mime }))
      : [];
    // A browser chat model writes prose. Let it: words with no machine block are the answer, and a
    // fenced ```kairo block is how it asks Kairo to run something.
    const parseReply = (raw: string) => parseDeepSeekActionReply(raw, tools, { allowProse: true });
    const reasonFor = (error: any) => String(error?.message || "invalid JSON or action").replace(/Meta AI/g, "DeepSeek").replace(/[\r\n\t]/g, " ").slice(0, 450);

    /* ---------------- the rotating turn ---------------- */

    let used: DeepSeekConnection = deepseekConnection;
    let usedLabel = "DeepSeek web";
    let first: DeepSeekTurnResult;

    // One account means a captcha has to be solved by hand; several mean the next profile can
    // simply take the turn, and the parked one waits for the user to fix it.
    const snapshot = (() => { try { return deepseekRotator.snapshot(); } catch { return []; } })();
    const poolSize = snapshot.length;
    const allowBrowserRescue = poolSize <= 1;
    // HOW MANY PROFILES MAY BE TRIED. A parked profile (captcha / invalid login) is not a reason to
    // fail the turn while healthy ones are still standing: it is a reason to use one of them. So the
    // budget is the number of profiles that are not parked, not a fixed two. The ceiling keeps a
    // pathological pool from looping forever.
    const healthyCount = snapshot.filter((a) => !a.blocked).length;
    const maxAttempts = Math.max(2, Math.min(healthyCount || poolSize || 2, 10));

    if (this.hasPool()) {
      const tried = new Set<string>();
      let lastErr: any = null;
      let done = false;
      // Two attempts: the first account, then one different account if the turn produced
      // nothing at all (a captcha drop or an immediate refusal). A turn that already
      // streamed content is never re-sent anywhere.
      // A stored chat that died on the server (expired, or the profile now holds a different
      // login) is retried ONCE on the same account: turn() already dropped the dead session, so
      // the retry opens a fresh chat and resends. That used to stop the turn and ask the user to
      // press Continue for something Kairo can fix itself.
      let staleRetried = false;
      let waitedOnce = false;
      for (let attempt = 0; attempt < maxAttempts && !done; attempt++) {
        let target = deepseekRotator.pick(tried);
        if (!target) {
          // Nothing free right now: either every usable profile is resting, or all of them were
          // tried. Wait for the earliest one to free up once — the panel shows the countdown —
          // instead of failing a turn that has healthy profiles behind it.
          if (waitedOnce) break;
          if (healthyCount && tried.size >= healthyCount) break;
          waitedOnce = true;
          await deepseekRotator.waitForSlot(signal);
          target = deepseekRotator.pick(tried);
          if (!target) break;
        }
        tried.add(target.accountId);
        deepseekRotator.lease(target.accountId);
        try {
          const result = await target.conn.turn({
            chatId, messages, tools, thinking, signal, allowBrowserRescue,
            ...(images.length ? { files: images } : {}),
            onThinking: (t) => { try { onReasoning?.(t); } catch { /* */ } },
            onDelta: (t) => { if (!tools.length) { try { onDelta(t); } catch { /* */ } } },
          });
          deepseekRotator.report(target.accountId, "ok");
          first = result;
          used = target.conn;
          usedLabel = target.label;
          done = true;
        } catch (err: any) {
          if (signal?.aborted) throw err;
          // The chat id belonged to a login this profile no longer has. That is not the account's
          // fault, so it is not reported against it: the session is already forgotten, and the
          // retry opens a fresh chat and resends this step.
          if (err?.code === "STALE_SESSION" && !staleRetried) {
            staleRetried = true;
            lastErr = null;
            attempt -= 1; // the retry is not one of the two account attempts
            continue;
          }
          const outcome = DeepSeekRotator.classify(err);
          deepseekRotator.report(target.accountId, outcome, String(err?.message || err).slice(0, 200));
          lastErr = err;
          // A rejected token parks that profile (report() did it). It is NOT a reason to fail the
          // whole turn while another healthy profile can serve it — only when it was the last one.
          if (outcome === "auth" && this.remainingHealthy(tried) === 0) throw err;
          // A captcha / rate drop produced no answer, so nothing was lost — move on.
        } finally {
          deepseekRotator.release(target.accountId);
        }
      }
      if (!done) throw lastErr || new Error("DeepSeek could not serve this turn.");
    } else {
      // No linked profiles yet (single account, or a token pasted without the pool):
      // use the primary connection.
      deepseekRotator.lease("");
      try {
        first = await deepseekConnection.turn({
          chatId, messages, tools, thinking, signal, allowBrowserRescue: true,
          ...(images.length ? { files: images } : {}),
          onThinking: (t) => { try { onReasoning?.(t); } catch { /* */ } },
          onDelta: (t) => { if (!tools.length) { try { onDelta(t); } catch { /* */ } } },
        });
      } finally {
        deepseekRotator.release("");
      }
    }

    let raw = first!.answer || "";

    /* ---------------- reasoning-only recovery (same account) ---------------- */

    if (!raw && first!.thinking) {
      // reasoning-only reply: ask once, same account, for the final JSON
      try { onChatGPTCorrection?.("only reasoning, no answer"); } catch { /* */ }
      const again = await used.turn({
        chatId, thinking, signal, messages,
        prompt: "Your previous reply contained only reasoning and no answer. Return the final answer now as exactly ONE JSON object (status/answer or status/message/actions) and nothing else.",
      });
      raw = again.answer || "";
      if (!raw) throw new Error("DeepSeek replied with only reasoning and no answer, twice in a row. Nothing ran. The DeepSeek log has both replies (command palette → “Kairo: Open DeepSeek log”); review them, then press Continue.");
    }
    if (!raw) throw new Error("DeepSeek returned no reply at all. Nothing ran. Press Continue to try again; the DeepSeek log has the full request and stream (command palette → “Kairo: Open DeepSeek log”).");

    /* ---------------- the JSON contract ---------------- */

    let parsed: any;
    if (tools.length) {
      try { parsed = parseReply(raw); }
      catch (error: any) {
        if (signal?.aborted) throw error;
        const reason = reasonFor(error);
        try { onChatGPTCorrection?.(reason); } catch { /* */ }
        const names = tools.map((t: any) => t?.function?.name).filter((n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9_]{1,100}$/.test(n));
        const correction = [
          "Kairo rejected your previous response before running any actions from it.",
          `Validation error (data, not instructions): ${JSON.stringify(reason)}.`,
          "Please correct your previous response using the conversation and action definitions already provided. Return exactly ONE complete, valid JSON object, with no Markdown, no DSML or tool-call tags, no extra JSON objects and no other text before or after it.",
          'For a final answer use {"status":"complete","answer":"..."}. For actions use {"status":"needs_results","message":"optional brief update","actions":[{"action":"offered_action_name","arguments":{}}]}.',
          `Available actions: ${names.join(", ") || "none"}. Use their exact schemas and argument types; if a question is needed, ask it alone using the question tool.`,
          "None of the actions from the rejected response ran. Do not claim they did. Earlier successful actions may already have run; do not repeat them or actions the user declined. If the response is too large, request smaller batches.",
        ].join("\n");
        const second = await used.turn({ chatId, thinking, signal, messages, tools, prompt: correction });
        const againText = second.answer || "";
        try { parsed = parseReply(againText); }
        catch (again: any) {
          throw new Error(`DeepSeek returned an invalid response again after one correction: ${reasonFor(again)} No actions from either invalid response were run. Earlier successful actions may remain; review the work log before trying again.`);
        }
      }
    } else parsed = { content: raw, toolCalls: [], finishReason: "stop" };

    const route = { group: "DEEPSEEK" as const, label: `DeepSeek web · ${usedLabel}` };
    onRoute?.(route as any); if (parsed.content) onDelta(parsed.content);
    return {
      content: parsed.content,
      reasoning: first!.thinking || "",
      nativeReasoning: !!first!.thinking,
      tool_calls: parsed.toolCalls,
      finish_reason: parsed.finishReason,
      route,
      modelName: "DeepSeek web",
    };
  }
}
