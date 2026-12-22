import { diffLines } from "diff";
import { currentRequestStart } from "./compaction";
import type { ChatMessage } from "../shared/protocol";
import { loadVerify, type VerifyInfo } from "./verify";
import { loadProjectRules } from "./projectRules";

/** Lines removed/added between two versions of a change (for "what changed since the failed try"). */
export function changedLines(before: string, after: string, max = 40): { changes: { op: "+" | "-"; text: string }[]; more?: number } {
  const changes: { op: "+" | "-"; text: string }[] = [];
  let total = 0;
  for (const part of diffLines(before || "", after || "")) {
    if (!part.added && !part.removed) continue;
    for (const line of part.value.replace(/\n$/, "").split("\n")) {
      if (!line.trim()) continue;
      total++;
      if (changes.length < max) changes.push({ op: part.added ? "+" : "-", text: line.slice(0, 300) });
    }
  }
  return total > changes.length ? { changes, more: total - changes.length } : { changes };
}

export function safeVerify(root: string): VerifyInfo {
  try { return loadVerify(root); } catch { return { commands: [], source: "none" }; }
}

export function safeRules(): string {
  try { return loadProjectRules(); } catch { return ""; }
}

/**
 * A one-off reminder for the retry after a failed reply: when the provider rejected made-up tool
 * calls, list the real tool names so the next attempt picks one of them.
 */
export function streamRetryHint(reason: string, tools: ReadonlyArray<{ function?: { name?: string } }> | undefined): string {
  if (!/hallucinat|tool call|tool_call|function call/i.test(reason)) return "";
  const names = (tools || []).map((t) => t?.function?.name).filter(Boolean).join(", ");
  const lazy = (tools || []).some((t) => t?.function?.name === "load_tools")
    ? " A tool listed only in the load_tools description must be loaded with load_tools before you call it."
    : "";
  return `Your previous reply was rejected because it called tools that do not exist. Call only these tools, with their exact names and JSON arguments: ${names || "(none — answer in plain text)"}.${lazy} If no tool is needed, answer in plain text.`;
}

/**
 * Tools the model loaded (load_tools) or already called in the request in progress: their full
 * descriptions are sent from then on.
 */
export function loadedToolNames(messages: ChatMessage[], groups: Record<string, { names: string[] }> = {}): Set<string> {
  const out = new Set<string>();
  for (let i = currentRequestStart(messages); i < messages.length; i++) {
    for (const tc of (messages[i] as any).tool_calls || []) {
      const name = tc.function?.name;
      if (name === "load_tools") {
        try {
          const a = JSON.parse(tc.function?.arguments || "{}");
          for (const raw of Array.isArray(a.names) ? a.names : []) {
            const token = String(raw);
            if (token.startsWith("group:")) {
              const group = groups[token.slice("group:".length)];
              if (group) for (const n of group.names) out.add(n);
              continue;
            }
            if (token.startsWith("info:")) continue; // asking about a tool is not loading it
            out.add(token);
          }
        } catch { /* ignore */ }
      } else if (name) out.add(name);
    }
  }
  return out;
}

/** Supabase tool arguments: kept as sent (the gateway checks them); invalid JSON becomes {} with an error. */
export function prepareSupabaseCall(name: string, raw: string): { name: string; args: any; error?: string } {
  try {
    const args = raw && raw.trim() ? JSON.parse(raw) : {};
    if (!args || typeof args !== "object" || Array.isArray(args)) return { name, args: {}, error: "The arguments must be a JSON object." };
    return { name, args };
  } catch { return { name, args: {}, error: "The arguments are not valid JSON. Send one JSON object with the tool's parameters." }; }
}
