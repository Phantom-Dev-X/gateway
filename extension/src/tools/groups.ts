/**
 * Tool groups.
 *
 * A small model with a small prompt budget should not have to guess arguments. Instead of listing
 * thirty-odd tools by name and hoping, the tools are arranged in named groups: the model asks for a
 * group ("group:git"), and every schema in it arrives in full — correct names, correct parameters.
 * If it only needs to know how ONE tool works before deciding, it asks for "info:<tool>" and gets the
 * description and parameter list as text, without spending schema room on all of them.
 *
 * Groups are descriptive, not exclusive: a tool may appear in two (run_command is both "run" and part
 * of a build flow). Every tool Kairo offers must appear in at least one group — a test enforces it,
 * because a tool in no group is a tool the model cannot reach once the prompt is compacted.
 */

export type ToolGroup = { about: string; names: string[] };

export const TOOL_GROUPS: Record<string, ToolGroup> = {
  files: {
    about: "reading, writing and editing files",
    names: ["read_file", "write_file", "edit_file", "list_files", "save_editor_file", "draft_file_chunk", "apply_file_draft", "find_edit_match", "read_output"],
  },
  search: {
    about: "finding code, symbols and their uses",
    names: ["search_files", "search_code", "find_symbol", "find_references", "symbol_info", "package_exports", "workspace_map"],
  },
  run: {
    about: "running commands, tests and reading problems",
    names: ["run_command", "get_problems"],
  },
  git: {
    about: "git facts, diffs, recorded changes and undoing them",
    names: ["git_info", "get_diff", "list_changes", "undo_changes"],
  },
  web: {
    about: "reading web pages and searching the web",
    names: ["fetch_url", "web_search"],
  },
  plan: {
    about: "asking the user a question, proposing a plan, finishing a plan",
    names: ["ask_question", "propose_plan", "offer_plan_finalization"],
  },
  media: {
    about: "images: generating, saving and inspecting them",
    names: ["generate_image", "save_image", "inspect_image"],
  },
  memory: {
    about: "earlier requests in this chat and past chats",
    names: ["recall_history", "recall_memory"],
  },
  models: {
    about: "asking another model a self-contained question",
    names: ["ask_haiku", "ask_sonnet", "ask_opus"],
  },
};

/** The groups that still have something to offer, given the tools offered in this mode. */
export function groupsFor(offered: Iterable<string>): Record<string, ToolGroup> {
  const have = new Set(offered);
  const out: Record<string, ToolGroup> = {};
  for (const [key, group] of Object.entries(TOOL_GROUPS)) {
    const names = group.names.filter((n) => have.has(n));
    if (names.length) out[key] = { about: group.about, names };
  }
  return out;
}

/** One line per group, for the load_tools description: `- group:git: <about> (a, b, c)`. */
export function groupLines(groups: Record<string, ToolGroup>): string[] {
  return Object.entries(groups).map(([key, g]) => `- group:${key}: ${g.about} (${g.names.join(", ")})`);
}

/** Every tool that no group mentions — must always be empty; a test enforces it. */
export function toolsNotInAnyGroup(all: string[]): string[] {
  const covered = new Set<string>();
  for (const g of Object.values(TOOL_GROUPS)) for (const n of g.names) covered.add(n);
  return all.filter((n) => n !== "load_tools" && !covered.has(n));
}

/**
 * Read what the model asked load_tools for and turn it into three lists: tools to load, tools it only
 * wants described, and names that mean nothing. `group:<key>` expands to that group's tools (limited to
 * the ones actually offered this turn, so a mode cannot be talked into a tool it does not have).
 */
export function readLoadRequest(
  requested: string[],
  groups: Record<string, ToolGroup>,
  offered: Iterable<string>,
): { load: string[]; info: string[]; unknown: string[] } {
  const have = new Set(offered);
  const load: string[] = [];
  const info: string[] = [];
  const unknown: string[] = [];
  for (const raw of requested) {
    const token = String(raw || "").trim();
    if (!token) continue;
    if (token.startsWith("group:")) {
      const key = token.slice("group:".length);
      const group = groups[key] || TOOL_GROUPS[key];
      if (!group) { unknown.push(token); continue; }
      const names = group.names.filter((n) => have.has(n));
      if (!names.length) { unknown.push(`${token} (nothing in it is available in this mode)`); continue; }
      load.push(...names);
      continue;
    }
    if (token.startsWith("info:")) {
      const name = token.slice("info:".length);
      if (have.has(name)) info.push(name); else unknown.push(token);
      continue;
    }
    if (have.has(token) && token !== "load_tools") load.push(token);
    else unknown.push(token);
  }
  return { load: [...new Set(load)], info: [...new Set(info)], unknown };
}
