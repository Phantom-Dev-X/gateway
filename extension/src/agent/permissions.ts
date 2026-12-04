import type { Permissions } from "../shared/protocol";
import { assessCommandRisk } from "../tools/shell";

/** Tools that only look at the workspace. */
export const READ_TOOLS = new Set(["read_file", "list_files", "search_files", "find_edit_match", "find_symbol", "search_code", "git_info"]);
/** Tools that change files (always behind an accepted plan in Build mode). */
export const EDIT_TOOLS = new Set(["edit_file", "write_file", "save_image"]);

export type ToolGate =
  /** Run without asking. */
  | { action: "run" }
  /** Ask first. `risk` is set when a terminal command looks destructive. */
  | { action: "ask"; kind: "read" | "terminal"; risk?: string };

/**
 * Decide whether a tool call needs the user's OK, from the Settings toggles.
 * Edits are not decided here: they are gated by plan approval (autoEdits) in the loop.
 */
export function gateTool(name: string, args: Record<string, unknown>, perms: Permissions): ToolGate {
  if (name === "run_command") {
    const risk = assessCommandRisk(String(args.command ?? "")) ?? undefined;
    if (risk && perms.confirmDestructive) return { action: "ask", kind: "terminal", risk };
    return perms.autoTerminal ? { action: "run" } : { action: "ask", kind: "terminal", risk };
  }
  if (READ_TOOLS.has(name) && !perms.autoReads) return { action: "ask", kind: "read" };
  return { action: "run" };
}
