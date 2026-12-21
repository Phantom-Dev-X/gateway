import { diffLines } from "diff";
import { currentRequestStart } from "./compaction";
import type { ChatMessage, PlanDraft, PlanProposal, StagePlan } from "../shared/protocol";
import { parsePlan } from "./plan";

export type ThinkState = "unknown" | "native" | "tags" | "none";

/**
 * Recency matters for weaker models: instructions at the very end of the context are followed far
 * more reliably than ones buried in the system prompt (Claude Code uses <system-reminder> tags the
 * same way). The reminder is added only to the outgoing request — never stored in history.
 * Models with built-in reasoning are not asked for a second <think> block (no double thinking).
 */
export function withThinkReminder(messages: ChatMessage[], state: ThinkState | boolean, extra = "", compact = false): ChatMessage[] {
  const last = messages[messages.length - 1];
  if (!last || (last.role !== "user" && last.role !== "tool") || typeof last.content !== "string") return messages;
  const st: ThinkState = state === true ? "none" : state === false ? "tags" : state;
  const notes: Record<ThinkState, string> = {
    unknown: "Think first — in your built-in reasoning if you have it, otherwise in a <think> block (Goal / Known / Missing / Next) — then respond or call tools.",
    native: "Think first in your built-in reasoning (no separate <think> block needed), then respond or call tools.",
    tags: "Start your response with the <think> block (Goal / Known / Missing / Next), then respond or call tools.",
    none: "Your previous response skipped the mandatory thinking. Start THIS response with a <think> block (Goal / Known / Missing / Next), then respond or call tools.",
  };
  const concise: Record<ThinkState, string> = {
    unknown: "Think briefly using native reasoning, or a <think> block if unavailable; then act.",
    native: "Think using native reasoning; do not duplicate it in <think>.",
    tags: "Use a brief <think> about the evidence and next action; then act.",
    none: "Use a brief <think> about the evidence and next action; then act.",
  };
  const note = (compact ? concise[st] : notes[st]) + (extra ? ` ${extra}` : "");
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n<system-reminder>${note}</system-reminder>` }];
}

/** Tools a stage executor gets: apply edits, run the plan's checks, read its own files as a fallback. */
export const STAGE_TOOLS = new Set(["edit_file", "write_file", "find_edit_match", "run_command", "read_file", "recall_memory", "save_image", "generate_image", "read_output", "get_problems", "find_references", "symbol_info", "package_exports"]);
export const STAGE_REMINDER = "Apply the next operation now with a tool call: no long reasoning, the plan already did the thinking. When all operations are done, finish with the RECEIPT line (or BLOCKED: reason).";
/** Prompt guidance only: never force a plan or prevent a legitimate answer or clarification. */
export const PLAN_DRAFT_REMINDER = "Plan mode: for a requested fix, once you have enough verified evidence, call offer_plan_finalization for the complete draft in this turn; a long explanation or 'shall I write a plan?' is not the plan card. If a material decision or evidence is missing, ask or explain the blocker. Ordinary questions get an answer. Inspect connected Supabase with read-only tools as needed; database changes use normal Build mode and configured approvals, not staged Supabase tools.";

/** Append a reminder to the last user/tool message of the outgoing request only (never stored). */
export function withReminder(messages: ChatMessage[], note: string): ChatMessage[] {
  const last = messages[messages.length - 1];
  if (!last || (last.role !== "user" && last.role !== "tool") || typeof last.content !== "string") return messages;
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n<system-reminder>${note}</system-reminder>` }];
}

/** The executor's "BLOCKED: reason" line (an operation could not be applied as written), or "". */
export function stageBlocked(output: string): string {
  const m = [...String(output || "").matchAll(/^BLOCKED:\s*(.+)$/gm)].at(-1);
  if (!m || /^RECEIPT:/m.test(output)) return "";
  const why = m[1].trim().slice(0, 300);
  return /[.!?]$/.test(why) ? why : why + ".";
}

/**
 * A Kairo staged plan written as JSON inside a reply — the whole reply, a fenced block, or a bare
 * object amid prose. Returns the plan and where its text is, or null. Only Kairo's own format
 * passes (parsePlan: 1–20 stages, each with OPUS/SONNET/HAIKU, exact files and a prompt).
 */
export function findStagePlan(text: string): { plan: StagePlan; start: number; end: number } | null {
  const src = String(text || "");
  if (!/"stages"\s*:\s*\[/.test(src) || !/"prompt"\s*:/.test(src)) return null;
  const candidates: { start: number; end: number; body: string }[] = [];
  for (const m of src.matchAll(/```(?:json)?[^\n]*\n([\s\S]*?)```/g)) candidates.push({ start: m.index!, end: m.index! + m[0].length, body: m[1] });
  const first = src.indexOf("{"), last = src.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push({ start: first, end: last + 1, body: src.slice(first, last + 1) });
  for (const c of candidates) {
    if (!/"stages"\s*:\s*\[/.test(c.body)) continue;
    try { return { plan: parsePlan(c.body), start: c.start, end: c.end }; } catch { /* not a valid plan */ }
  }
  return null;
}

/** A staged plan as short readable text (what the chat history keeps instead of the JSON). */
export function stagePlanSummary(plan: StagePlan): string {
  return [`Staged plan "${plan.title}" (${plan.stages.length} stage${plan.stages.length === 1 ? "" : "s"}):`,
    ...plan.stages.map((s, i) => `${i + 1}. ${s.title} [${s.group}] files: ${s.files.join(", ")}${s.summary ? ` — ${s.summary}` : ""}`)].join("\n");
}

export function draftSummary(d: PlanDraft): string {
  return [`Draft plan "${d.title}":`, ...d.steps.map((s, i) => `${i + 1}. ${s.title}${s.detail ? ` — ${s.detail}` : ""}`)].join("\n");
}

/** Plan mode: may this command run, must the user OK it, or is it refused? Reads package.json scripts. */
/** Hidden reminder when a Build reply ends without checking its code changes (sent at most twice per request). */
export function finalCheckPrompt(state: "needed" | "failed", verify?: string[], lastCheck = ""): string {
  const named = verify?.length ? verify.map((c) => `\`${c}\``).join(" and ") : "";
  const diagnostics = " Also check current editor diagnostics with get_problems on each edited source file; report remaining errors or unavailable reports honestly. Report each check's actual status separately and do not infer build, UI, lint or test success from a type check.";
  if (state === "failed") return `[Kairo: final check] The last check${lastCheck ? ` (\`${lastCheck.slice(0, 120)}\`)` : ""} failed. Fix the cause and run it again until it passes (never weaken or delete tests to make them pass).${named ? ` This project's verify command ${named} must pass before you say the work is done.` : ""} If you are truly stuck after several different fixes, stop and tell the user exactly what still fails and what you tried.${diagnostics}`;
  if (named) return `[Kairo: final check] You changed code, but this project's verify command has not passed since your last edit: ${named} (saved in .kairo/verify.txt). Run it now with run_command, fix anything that fails and run it again until it passes. Other checks (lint, a bare tsc) do not replace it. Do not write new tests without asking the user. If it truly cannot run here (a tool is missing), say exactly why in one line and what the user should run.${diagnostics}`;
  if (verify) return "[Kairo: final check] You changed code but nothing has checked it since your last edit, and this project has no saved verify command (no build script found, e.g. a bot or scripts). Work out the most reliable check that proves your change works cleanly and exits by itself: the tests, a type check, `node --check` on the changed files, or importing/starting the program in a mode that stops on its own (never a server or bot that keeps running). Run it with run_command and \"verify\": true (Kairo saves it for next time), fix anything that fails and run it again until it passes. If truly nothing can be run, say exactly why in one line." + diagnostics;
  return "[Kairo: final check] You changed code but have not run a check since your last edit. Run the project's existing checks now with run_command (see the package.json scripts or equivalent: build, type check, lint, tests; they run without asking), fix anything that fails and run them again until they pass. Do not write new tests without asking the user. If no check applies to this project, or you already ran one under another name, say so in one line and finish." + diagnostics;
}

/**
 * The line shown under the final answer when code changed in this request but no check passed
 * after the last change ("" when verified, or when no code changed). Facts only: what really ran.
 */
export function notVerifiedLine(state: "none" | "needed" | "failed" | "passed" | "declined", lastCheck = "", verify: string[] = []): string {
  const name = lastCheck ? ` (\`${lastCheck.length > 80 ? lastCheck.slice(0, 77) + "…" : lastCheck}\`)` : "";
  if (state === "needed" && verify.length) return `⚠ **Not verified:** this project's check (${verify.map((c) => `\`${c}\``).join(" and ")}) did not pass after the last change, so it is not confirmed to build or work, whatever the answer above says. Ask Kairo to run it, or run it yourself.`;
  if (state === "needed") return "⚠ **Not verified:** the code was changed, but no check (build, type check, lint or tests) ran after the last change. Whatever the answer above says, it has not been tested. Run the project's build, or ask Kairo to run its checks.";
  if (state === "failed") return `⚠ **Not verified:** the last check${name} failed, so these changes are not confirmed to work, whatever the answer above says. Ask Kairo to fix it, or run the check yourself.`;
  if (state === "declined") return `⚠ **Not verified:** the check${name} was declined or stopped, so these changes have not been tested.`;
  return "";
}

/** Validate propose_plan arguments (already alias-normalized by prepareToolCall). */
export type { PlanProposal } from "../shared/protocol";

export function parsePlanProposal(rawArgs: string): { plan?: PlanProposal; error?: string } {
  let a: any;
  try { a = JSON.parse(rawArgs || "{}"); } catch { return { error: "propose_plan arguments must be a JSON object." }; }
  const summary = typeof a.summary === "string" ? a.summary.trim() : "";
  const steps = Array.isArray(a.steps) ? a.steps.map((x: any) => String(x).trim()).filter(Boolean) : [];
  const files = Array.isArray(a.files) ? [...new Set<string>(a.files.map((x: any) => String(x).trim().replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean))] : null;
  const example = ' Example: {"summary":"…","steps":["src/app.js: …"],"files":["src/app.js"]}';
  if (!summary || summary.length > 2000) return { error: "propose_plan needs a summary (1-2000 characters)." + example };
  if (!steps.length || steps.length > 30) return { error: "propose_plan needs 1-30 concrete steps." + example };
  if (!files) return { error: "propose_plan needs files: the exact paths you will create or modify ([] if the plan only reads)." + example };
  if (files.length > 40) return { error: "Too many files for one plan (max 40). Split the work into smaller plans." };
  if (files.some(f => /[*?]/.test(f))) return { error: "List exact file paths in files, no wildcards." };
  const verification = typeof a.verification === "string" && a.verification.trim() ? a.verification.trim().slice(0, 1000) : undefined;
  return { plan: { summary, steps: steps.map((x: string) => x.slice(0, 600)), files, verification } };
}
