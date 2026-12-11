import type { GatewayModel, PlanDraft, StagePlan } from "../shared/protocol";
export type { PlanStage, StagePlan } from "../shared/protocol";

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const strList = (v: unknown, maxItems: number, maxLen: number) =>
  Array.isArray(v) ? v.map((x) => str(typeof x === "string" ? x : x == null ? "" : String(x), maxLen)).filter(Boolean).slice(0, maxItems) : [];

/**
 * Plan mode's offer_plan_finalization arguments → overview + draft plan cards.
 * Accepts the structured form ({title, overview, findings, risks, steps}) and the older
 * single `draft` text (shown as the overview).
 */
export function parseDraft(rawArgs: string): { draft?: PlanDraft; error?: string } {
  let a: any;
  try { a = JSON.parse(rawArgs || "{}"); } catch { return { error: "offer_plan_finalization arguments must be a JSON object." }; }
  const legacy = str(a.draft, 12000);
  const steps = Array.isArray(a.steps)
    ? a.steps.map((s: any) => typeof s === "string" ? { title: str(s, 200), detail: "" } : { title: str(s?.title, 200), detail: str(s?.detail, 1200) }).filter((s: any) => s.title).slice(0, 20)
    : [];
  const draft: PlanDraft = {
    title: str(a.title, 200) || "Draft plan",
    overview: str(a.overview, 4000) || legacy,
    findings: strList(a.findings, 12, 400),
    risks: strList(a.risks, 8, 400),
    steps,
  };
  if (!steps.length && legacy.length < 60) {
    return { error: 'Offer finalization only with an actionable draft: {"title":"…","overview":"what you found and the approach","findings":["…"],"risks":["…"],"steps":[{"title":"…","detail":"files and changes"}]}' };
  }
  return { draft };
}
/** A model-generated plan failed schema validation; safe to request a corrected plan. */
export class PlanValidationError extends Error {
  constructor(message: string) { super(message); this.name = "PlanValidationError"; }
}

export function parsePlan(text: string): StagePlan {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new PlanValidationError("The model did not return a JSON plan.");
  let raw: any;
  try { raw = JSON.parse(text.slice(start, end + 1)); }
  catch { throw new PlanValidationError("The plan JSON was invalid."); }
  if (!raw || !Array.isArray(raw.stages) || !raw.stages.length || raw.stages.length > 20) throw new PlanValidationError("A plan must have 1–20 stages.");
  const stages = raw.stages.map((s: any, i: number) => {
    const group = typeof s?.group === "string" ? s.group.trim().toUpperCase() : "";
    if (!["OPUS", "SONNET", "HAIKU"].includes(group)) {
      throw new PlanValidationError(`Stage ${i + 1} has a missing or invalid group; use HAIKU, SONNET, or OPUS.`);
    }
    if (typeof s?.prompt !== "string" || !s.prompt.trim()) {
      throw new PlanValidationError(`Stage ${i + 1} has a missing or empty prompt.`);
    }
    if (s.prompt.length > 10000) {
      throw new PlanValidationError(`Stage ${i + 1} prompt is ${s.prompt.length} characters; the maximum is 10000. Split the operations into stages without dropping details.`);
    }
    if (!Array.isArray(s.files) || !s.files.length || s.files.length > 20 || s.files.some((f: unknown) => typeof f !== "string" || !f.trim() || f.length > 500 || /[*?\0\r\n]/.test(f))) {
      throw new PlanValidationError(`Stage ${i + 1} must list 1–20 exact workspace-relative file paths (no globs).`);
    }
    const prompt = s.prompt.trim();
    const title = str(s.title, 120) || prompt.split(/\r?\n/)[0].replace(/^stage\s*\d+\s*[:.-]\s*/i, "").slice(0, 80) || `Stage ${i + 1}`;
    return { group: group as GatewayModel, title, summary: str(s.summary, 400), prompt, files: [...new Set<string>(s.files)] };

  });
  return { title: typeof raw.title === "string" ? raw.title.slice(0, 200) : "Plan", stages };
}
export function parseReceipt(text: string): string {
  const matches = [...text.matchAll(/^RECEIPT:\s*(.+)$/gm)];
  const receipt = matches.at(-1)?.[1]?.trim();
  if (!receipt || Buffer.byteLength(receipt, "utf8") > 200 || receipt.split(/\r?\n/).length > 10) {
    throw new Error("Stage did not produce a valid receipt (one RECEIPT line, at most 200 UTF-8 bytes). Stage paused; review changes before retrying.");
  }
  return receipt;
}

/** "finalize", "finalize the plan", "ok finalize it now", "finalise plan pls"… */
const FINALIZE_WORDS = /^\s*(?:(?:ok(?:ay)?|yes|yeah|go|now|pls|please|alright)[\s,!.]*)*finali[sz]e(?:\s+(?:the|this|my|it|that))?(?:\s+(?:draft|plan))*(?:[\s,]+(?:now|pls|please|then))*[\s.!]*$/i;
export function isFinalizeCommand(text: string): boolean { return FINALIZE_WORDS.test(text); }
