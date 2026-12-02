import { GatewayModel } from "./types";

export interface PlanStage { group: GatewayModel; prompt: string; files: string[] }
export interface StagePlan { title: string; stages: PlanStage[] }
export function parsePlan(text: string): StagePlan {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("The model did not return a JSON plan. Please finalize again.");
  let raw: any;
  try { raw = JSON.parse(text.slice(start, end + 1)); }
  catch { throw new Error("The plan JSON was invalid. Please finalize again."); }
  if (!raw || !Array.isArray(raw.stages) || !raw.stages.length || raw.stages.length > 20) throw new Error("A plan must have 1–20 stages.");
  const stages = raw.stages.map((s: any, i: number) => {
    const group = String(s?.group || "").toUpperCase();
    if (!["OPUS", "SONNET", "HAIKU"].includes(group) || typeof s?.prompt !== "string" || !s.prompt.trim() || s.prompt.length > 10000) {
      throw new Error(`Stage ${i + 1} needs a group and a non-empty prompt under 10000 characters.`);
    }
    if (!Array.isArray(s.files) || !s.files.length || s.files.length > 20 || s.files.some((f: unknown) => typeof f !== "string" || !f.trim() || f.length > 500 || /[*?\0\r\n]/.test(f))) {
      throw new Error(`Stage ${i + 1} must list 1–20 exact workspace-relative file paths (no globs).`);
    }
    return { group: group as GatewayModel, prompt: s.prompt.trim(), files: [...new Set<string>(s.files)] };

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
