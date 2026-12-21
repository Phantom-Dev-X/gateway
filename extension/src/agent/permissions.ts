import type { Permissions } from "../shared/protocol";
import { assessCommandRisk } from "../tools/shell";

/** Tools that only look at the workspace. */
export const READ_TOOLS = new Set(["read_file", "list_files", "search_files", "find_edit_match", "find_symbol", "search_code", "git_info", "get_problems", "find_references", "symbol_info", "package_exports"]);
/** Tools that change files (always behind an accepted plan in Build mode). */
export const EDIT_TOOLS = new Set(["edit_file", "write_file", "draft_file_chunk", "apply_file_draft", "save_editor_file", "save_image", "generate_image"]);

/**
 * The project's own checks: build, type check, lint, existing tests, alone (optionally after
 * `cd <subfolder> &&`, with `2>&1` and one output filter). Anything chained, redirected or
 * substituted is not a plain check and goes through the normal approval.
 */
const CHECK_TOOL = String.raw`(?:(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:build|test|tests|lint|typecheck|type-check|check|check-types|types|tsc|verify|validate|compile)(?::[\w:-]+)?|npx\s+(?:--no-install\s+)?(?:tsc|eslint|vitest(?:\s+run)?|jest|next\s+build|vite\s+build|prettier\s+--check|biome\s+(?:check|lint|ci)|svelte-check|vue-tsc|astro\s+check)|tsc|eslint|vitest\s+run|jest|node\s+--test|deno\s+(?:check|lint|test)|pytest|python3?\s+-m\s+(?:pytest|mypy|unittest|compileall|py_compile)|py\s+-m\s+(?:pytest|mypy|unittest)|mypy|ruff\s+check|flake8|cargo\s+(?:check|build|test|clippy)|go\s+(?:build|test|vet)|dotnet\s+(?:build|test)|mvn\s+(?:-q\s+)?(?:compile|test|verify)|(?:\.\/)?gradlew?(?:\.bat)?\s+(?:build|test|check)|flutter\s+(?:analyze|test)|dart\s+analyze|swift\s+(?:build|test)|composer\s+test)`;
const ARGS = String.raw`(?:\s+(?:[\w@./:=,+%-]+|"[^"$\`]*"|'[^']*'))*`;
const FILTER = String.raw`(?:\s+2>&1)?(?:\s*\|\s*(?:head|tail|grep|findstr|select-string)${ARGS})?`;
const CD = String.raw`(?:cd\s+(?![^&]*\.\.)(?![\/]|[A-Za-z]:)[\w./-]+\s*&&\s*)?`;
const CHECK_COMMAND = new RegExp(`^\s*${CD}${CHECK_TOOL}${ARGS}${FILTER}\s*$`, "i");

export function isCheckCommand(command: string): boolean {
  return command.length <= 300 && !/[\r\n]/.test(command) && CHECK_COMMAND.test(command);
}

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
    if (perms.autoTerminal) return { action: "run" };
    // Checks run straight away so the AI can test and fix its work (Plan mode still asks: see runTerminal).
    if (!risk && perms.autoChecks !== false && isCheckCommand(String(args.command ?? ""))) return { action: "run" };
    return { action: "ask", kind: "terminal", risk };
  }
  if (READ_TOOLS.has(name) && !perms.autoReads) return { action: "ask", kind: "read" };
  return { action: "run" };
}
