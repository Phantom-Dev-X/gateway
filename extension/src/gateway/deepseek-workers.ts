/**
 * Boss/worker task running (Batch 2): the boss chat delegates a task to a worker
 * DeepSeek account through `assign_task`. The worker runs the task with the full
 * Kairo tool set in its own chat/session on its own account (so message load spreads
 * across accounts), and its final report goes back to the boss as the tool result.
 */
import { DeepSeekConnection } from "./deepseek";
import { parseMetaActionResponse } from "./meta";

/* ---------------- shared reply parsing (JSON contract + DeepSeek DSML) ---------------- */

function decodeCodeFence(s: string): string {
  const m = /^```(\w*)\r?\n([\s\S]*?)\r?\n?```$/.exec(String(s).trim());
  return m ? m[2] : s;
}

/**
 * Parse one DeepSeek action reply: the Kairo JSON contract, or the native DSML
 * tool-call markup DeepSeek sometimes leaks (translated into the same shape).
 * Throws with plain-worded errors; validation is the shared Meta action parser.
 */
export function parseDeepSeekActionReply(raw: string, tools: any[]): ReturnType<typeof parseMetaActionResponse> {
  const replyText = String(raw ?? "").trim();
  if (!replyText) throw new Error("DeepSeek returned an empty response.");
  // DeepSeek sometimes leaks its native DSML tool-call markup instead of the JSON
  // contract. Translate it into the same action shape and validate it all the same.
  if (/<\s*[｜|]*\s*DSML/i.test(replyText)) {
    const invokeRe = /<\s*[｜|]*\s*DSML\s*[｜|]*\s*invoke\b([^>]*)>([\s\S]*?)<\s*\/\s*[｜|]*\s*DSML\s*[｜|]*\s*invoke\s*>/gi;
    const actions: { action: string; arguments: any }[] = [];
    let im: RegExpExecArray | null;
    while ((im = invokeRe.exec(replyText))) {
      const name = (/\bname="([^"]+)"/.exec(im[1]) || [])[1] || "";
      const args: any = {};
      const paramRe = /<\s*[｜|]*\s*DSML\s*[｜|]*\s*parameter\b([^>]*)>([\s\S]*?)<\s*\/\s*[｜|]*\s*DSML\s*[｜|]*\s*parameter\s*>/gi;
      let pm: RegExpExecArray | null;
      while ((pm = paramRe.exec(im[2]))) {
        const pname = (/\bname="([^"]+)"/.exec(pm[1]) || [])[1] || "";
        const rawVal = pm[2].trim();
        const isJson = /string\s*=\s*"false"/i.test(pm[1]) || pname === "arguments";
        let val: any = rawVal;
        if (isJson) { try { val = JSON.parse(rawVal); } catch { val = rawVal; } }
        if (pname === "arguments" && val && typeof val === "object" && !Array.isArray(val)) Object.assign(args, val);
        else if (pname) args[pname] = val;
      }
      if (name) actions.push({ action: name, arguments: args });
    }
    if (actions.length) {
      const visible = replyText
        .replace(invokeRe, "")
        .replace(/<\s*\/?\s*[｜|]*\s*DSML\s*[｜|]*\s*\/?\s*(?:calls|parameter|invoke)\b[^>]*>/gi, "")
        .trim();
      const payload: any = { status: "needs_results", actions };
      if (visible) payload.message = visible.slice(0, 1500);
      return parseMetaActionResponse(JSON.stringify(payload), tools);
    }
  }
  const src = decodeCodeFence(replyText);
  let obj: any;
  try {
    obj = JSON.parse(src);
  } catch {
    const start = src.indexOf("{");
    const end = src.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        obj = JSON.parse(src.slice(start, end + 1));
      } catch {
        throw new Error("DeepSeek's response is not valid JSON.");
      }
    } else {
      throw new Error("DeepSeek's response is not valid JSON.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("DeepSeek's response must be one JSON object.");
  return parseMetaActionResponse(JSON.stringify(obj), tools);
}

/* ---------------- worker runner ---------------- */

export interface WorkerTaskResult {
  ok: boolean;
  report: string;
  steps: number;
  accountId: string;
  chatId: string;
}

function workerBrief(task: string, sandboxed: boolean): string {
  return [
    "You are a Kairo WORKER running one task on a coding project. Use the available actions (read files, edit files, run commands, search) to actually DO the task — not just describe it.",
    sandboxed
      ? "Your file changes land in a sandbox copy of the project: the real files are untouched until the manager reviews and accepts them. Still make the changes real and complete (the manager runs checks on them). Run commands and tests normally to verify your work."
      : "Work until the task is complete.",
    "Work until the task is complete, then reply with {\"status\":\"complete\",\"answer\":\"what you did, key results, and anything the manager must know\"}.",
    "Do not ask the user questions; use your best judgment and note assumptions in the final answer.",
    "",
    "TASK:",
    task,
  ].join("\n");
}

/**
 * Run one worker task to completion (or the step cap). Each step is a full DeepSeek
 * turn on the worker's account; tool results feed back as "## Result of …" messages,
 * exactly like the main loop's conversation discipline.
 */
export async function runWorkerTask(opts: {
  conn: DeepSeekConnection;
  accountId: string;
  task: string;
  tools: any[];
  executeTool: (name: string, args: any) => Promise<{ ok: boolean; output: string }>;
  onProgress?: (line: string) => void;
  maxSteps?: number;
  signal?: AbortSignal;
  /** Continue an earlier worker conversation (a revision task keeps its memory). */
  chatId?: string;
  /** True when file changes go to a sandbox for manager review. */
  sandboxed?: boolean;
  /**
   * Captcha rotation (Batch 5): called when the account fails like a captcha drop.
   * Return the next healthy connection to continue the SAME task conversation on,
   * or null to stop. The task memory (messages) always carries over.
   */
  nextConn?: (failedAccountId: string, reason: string) => { conn: DeepSeekConnection; accountId: string } | null;
}): Promise<WorkerTaskResult> {
  const maxSteps = opts.maxSteps ?? 12;
  const chatId = opts.chatId || `worker-${opts.accountId.replace(/[^a-z0-9]/gi, "")}-${Date.now().toString(36)}`;
  let conn = opts.conn;
  let accountId = opts.accountId;
  const messages: { role: "user" | "assistant"; content: string }[] = [{ role: "user", content: workerBrief(opts.task, !!opts.sandboxed) }];
  let corrections = 0;
  let steps = 0;
  let rotations = 0;
  for (let i = 0; i < maxSteps; i++) {
    if (opts.signal?.aborted) return { ok: false, report: "The worker run was stopped before finishing.", steps, accountId, chatId };
    steps++;
    let raw = "";
    try {
      const r = await conn.turn({ chatId, messages, tools: opts.tools, thinking: false, signal: opts.signal });
      raw = r.answer || "";
    } catch (err: any) {
      // Captcha drop: pause this account's part and rotate the task to another account,
      // carrying the whole conversation so nothing is lost.
      if ((err?.code === "CAPTCHA" || err?.code === "AUTH") && opts.nextConn && rotations < 2) {
        const swap = opts.nextConn(accountId, String(err?.message || "captcha"));
        if (swap) {
          rotations++;
          conn = swap.conn;
          accountId = swap.accountId;
          messages.push({ role: "user", content: "Continue the task from where you left off (the previous account hit a captcha; your context is fully carried over)." });
          i--; // this step did not consume a work step
          continue;
        }
      }
      return { ok: false, report: `The worker's request failed: ${String(err?.message || err).slice(0, 500)}`, steps, accountId, chatId };
    }
    let parsed: ReturnType<typeof parseDeepSeekActionReply>;
    try {
      parsed = parseDeepSeekActionReply(raw, opts.tools);
    } catch (err: any) {
      if (corrections >= 2) return { ok: false, report: `The worker's replies were not valid task responses: ${String(err?.message || err).slice(0, 500)}`, steps, accountId, chatId };
      corrections++;
      messages.push({ role: "assistant", content: raw.slice(0, 4000) });
      messages.push({
        role: "user",
        content: `Your reply was rejected: ${String(err?.message || err).slice(0, 400)}. Reply with exactly ONE JSON object of the agreed shape — {"status":"complete","answer":"…"} or {"status":"needs_results","message":"…","actions":[{"action":"name","arguments":{…}}]}. No DSML or tool-call tags.`,
      });
      continue;
    }
    if (!parsed.toolCalls.length) {
      return { ok: true, report: String(parsed.content || raw || "").slice(0, 8000), steps, accountId, chatId };
    }
    messages.push({ role: "assistant", content: raw.slice(0, 4000) });
    for (const call of parsed.toolCalls) {
      let args: any = {};
      try { args = JSON.parse(call.arguments || "{}"); } catch { args = {}; }
      try { opts.onProgress?.(`Worker is running ${call.name}`); } catch { /* */ }
      let out: { ok: boolean; output: string };
      try {
        out = await opts.executeTool(call.name, args);
      } catch (err: any) {
        out = { ok: false, output: `Tool failed: ${String(err?.message || err).slice(0, 500)}` };
      }
      messages.push({ role: "user", content: `## Result of ${call.name}\n${String(out?.output || "").slice(0, 8000)}` });
    }
  }
  return {
    ok: false,
    report: `The worker stopped after ${maxSteps} steps without a final answer. Last thing it saw: ${String(messages[messages.length - 1]?.content || "").slice(0, 1500)}`,
    steps,
    accountId,
    chatId,
  };
}

/* ---------------- background worker jobs (Batch 4: parallel + async reports) ---------------- */

export interface WorkerJob {
  id: string;
  label: string;
  accountId: string;
  /** The chat that dispatched the job — its report goes back here. */
  chatId: string;
  task: string;
  startedAt: number;
  status: "running" | "done" | "failed" | "needs_review";
}

export interface WorkerReport {
  job: WorkerJob;
  ok: boolean;
  report: string;
  steps: number;
}

const workerJobs = new Map<string, WorkerJob>();
let workerReportHandler: ((r: WorkerReport) => void) | null = null;

/** The host (Kairo view provider) registers where finished worker reports are delivered. */
export function setWorkerReportHandler(fn: ((r: WorkerReport) => void) | null) {
  workerReportHandler = fn;
}

export function listWorkerJobs(): WorkerJob[] {
  return [...workerJobs.values()];
}

/**
 * Start a worker task in the background ("wait: false" dispatch). The boss continues
 * immediately; when the worker finishes, the report handler fires so the report lands
 * in the dispatching chat and the boss can decide the next step.
 */
export function startWorkerJob(opts: {
  conn: DeepSeekConnection;
  accountId: string;
  label: string;
  /** The dispatching chat — the report is delivered here. */
  chatId: string;
  /** The worker's own conversation key (revisions continue it). */
  workerChatId?: string;
  task: string;
  tools: any[];
  executeTool: (name: string, args: any) => Promise<{ ok: boolean; output: string }>;
  onProgress?: (line: string) => void;
  maxSteps?: number;
  signal?: AbortSignal;
  sandboxed?: boolean;
  nextConn?: (failedAccountId: string, reason: string) => { conn: DeepSeekConnection; accountId: string } | null;
}): { id: string } {
  const id = `job-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  const job: WorkerJob = {
    id,
    label: opts.label,
    accountId: opts.accountId,
    chatId: opts.chatId,
    task: opts.task,
    startedAt: Date.now(),
    status: "running",
  };
  workerJobs.set(id, job);
  void runWorkerTask({
    conn: opts.conn,
    accountId: opts.accountId,
    task: opts.task,
    tools: opts.tools,
    executeTool: opts.executeTool,
    onProgress: opts.onProgress,
    maxSteps: opts.maxSteps,
    signal: opts.signal,
    chatId: opts.workerChatId || opts.chatId,
    sandboxed: opts.sandboxed,
    nextConn: opts.nextConn,
  }).then((result) => {
    job.status = result.ok ? "done" : (opts.sandboxed ? "needs_review" : "failed");
    const report = !result.ok && opts.sandboxed
      ? "⚠ FLAGGED FOR INSPECTION — the worker hit an issue before finishing. Its partial work is kept in the sandbox and nothing is applied. Show the user and wait for their verdict: \"good\" keeps the work (then apply with worker_changes accept), \"remove\" discards it (worker_changes reject).\n\n" + result.report
      : result.report;
    try { workerReportHandler?.({ job, ok: result.ok, report, steps: result.steps }); } catch { /* */ }
  }).catch((err: any) => {
    job.status = "failed";
    try { workerReportHandler?.({ job, ok: false, report: `The worker run failed: ${String(err?.message || err).slice(0, 500)}`, steps: 0 }); } catch { /* */ }
  });
  return { id };
}
