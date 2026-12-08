import { saveSnapshot } from './memoryArchive.js';
import { chunkUserFiles } from './fileChunker.js';
import { getMode, setMode } from './modeState.js';

const tokenMetrics = {
  requestsOptimized: 0,
  totalTokensSaved: 0
};

export function getTokenStats() {
  return { ...tokenMetrics };
}

function estimateTokens(obj) {
  const serialized = JSON.stringify(obj, (key, value) =>
    key === 'url' && typeof value === 'string' && /^data:image\//i.test(value)
      ? 'x'.repeat(8192)
      : value
  );
  return Math.ceil(serialized.length / 4);
}

/** Gateway notes for clients without their own mode handling (Claude Desktop, Claude Code). */
export const ASK_RULE = '- Understand first. If something important is missing (which project or folder, which file, what exactly should happen, which of several options), ask the user a short question before searching or changing anything; use your ask-the-user tool if you have one (e.g. AskUserQuestion). A quick targeted look is fine (e.g. a folder named after what the user said); scanning the whole disk or guessing is not.';
export const SEARCH_RULE = '- Search smart: start inside the project folder with the names the user gave. Keep node_modules, .git, dist, build, out, .next and coverage out of file searches and globs (search a path inside the project, use patterns or ignore options that skip them) unless the task really is about a dependency or build output.';
export const CHECK_RULE = '- Final check before you say it is done: after changing code, run the project\'s existing checks without asking (see its package.json scripts or equivalent: build, type check, lint, tests). If one fails, fix the cause and run it again; keep going until everything passes. Never weaken or delete tests to make them pass. Ask the user before writing NEW tests. Stop only when you are truly stuck (the same error after several different fixes), and then say exactly what still fails.';

function isDeferredTool(toolName = '') {
  if (toolName.startsWith('mcp__plugins__') || toolName.startsWith('mcp__skills__')) {
    return 'always_strip';
  }
  const deferredPatterns = [
    'web_search',
    'WebSearch',
    'fetch_url',
    'web_fetch',
    'screenshot_artifact',
    'screenshot_file_preview',
    'read_widget_context',
    'ask_opus',
    'ask_sonnet',
    'ask_haiku',
    'list_background_commands',
    'stop_background_command'
  ];
  return deferredPatterns.some((p) => toolName.endsWith(p) || toolName.includes(p)) ? 'defer' : 'keep';
}

function getLatestUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      const content = messages[i].content;
      if (typeof content === 'string') return content.toLowerCase();
      if (Array.isArray(content)) return content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n').toLowerCase();
    }
  }
  return '';
}

function getRecentlyUsedToolNames(messages = []) {
  const used = new Set();
  for (const msg of messages.slice(-8)) {
    if (Array.isArray(msg?.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.function?.name) used.add(tc.function.name);
      }
    }
  }
  return used;
}

function extractToolTargetKey(toolName, argsStr) {
  try {
    const parsed = JSON.parse(argsStr || '{}');
    return parsed.file_path || parsed.path || parsed.url || parsed.AbsolutePath || parsed.Path || null;
  } catch {
    return null;
  }
}

function compactDuplicateReadsAndOldWrites(messages) {
  const out = messages.map((m) => (m ? { ...m } : m));
  const toolCallInfoById = new Map();

  for (let i = 0; i < out.length; i++) {
    const msg = out[i];
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      msg.tool_calls = msg.tool_calls.map((tc) => {
        const fnName = tc.function?.name || '';
        const argsStr = tc.function?.arguments;
        const targetKey = extractToolTargetKey(fnName, argsStr);
        let chunkKey = targetKey;
        if (targetKey) {
          try {
            const parsedArgs = JSON.parse(argsStr || '{}');
            const start = parsedArgs.start_line ?? parsedArgs.startLine ?? parsedArgs.offset ?? null;
            const end = parsedArgs.end_line ?? parsedArgs.endLine ?? parsedArgs.limit ?? null;
            if (start !== null || end !== null) {
              chunkKey = `${targetKey}:${start ?? '*'}-${end ?? '*'}`;
            }
          } catch { }
        }
        if (tc.id) {
          toolCallInfoById.set(tc.id, { fnName, targetKey, chunkKey, msgIndex: i });
        }

        // Archive large Write tool arguments older than last 4 messages
        if (i < out.length - 4 && (fnName === 'Write' || fnName.endsWith('write_file')) && typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 500) {
          const snapId = saveSnapshot({
            kind: 'snap',
            key: targetKey || fnName,
            content: tc.function.arguments,
            meta: { tool: fnName, turn: i }
          });
          // Keep the original argument names so the history still shows a schema-valid
          // call. Replacing them with invented keys teaches models to send wrong params.
          let archivedArgs;
          try {
            const parsed = JSON.parse(tc.function.arguments);
            archivedArgs = { ...parsed };
            for (const key of ['content', 'contents', 'text', 'file_text']) {
              if (typeof archivedArgs[key] === 'string') archivedArgs[key] = `[${archivedArgs[key].length} chars archived as ${snapId}; call recall_memory with this id to view]`;
            }
          } catch {
            archivedArgs = { path: targetKey || 'unknown', content: `[archived as ${snapId}; call recall_memory with this id to view]` };
          }
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: JSON.stringify(archivedArgs)
            }
          };
        }
        return tc;
      });
    }
  }

  // Deduplicate repeated Read / fetch_url outputs (keep newest, archive stale older ones)
  const seenTargets = new Set();
  for (let i = out.length - 1; i >= 0; i--) {
    const msg = out[i];
    if (msg?.role !== 'tool' || !msg.tool_call_id) continue;
    const info = toolCallInfoById.get(msg.tool_call_id);
    if (!info || !info.targetKey) continue;

    const isReadable = info.fnName === 'Read' || info.fnName.endsWith('fetch_url') || info.fnName.endsWith('read_file');
    if (!isReadable) continue;
    // A client's "unchanged since last read" notice points at the older full result;
    // it must not cause that older result to be archived.
    if (typeof msg.content === 'string' && msg.content.startsWith('[Unchanged')) continue;

    const dedupeKey = `${info.fnName}:${info.chunkKey || info.targetKey}`;
    if (seenTargets.has(dedupeKey) && typeof msg.content === 'string' && msg.content.length > 250) {
      const snapId = saveSnapshot({
        kind: 'snap',
        key: info.targetKey,
        content: msg.content,
        meta: { tool: info.fnName, staleTurn: i }
      });
      msg.content = `[Stale ${info.fnName} of ${info.targetKey} archived as ${snapId} — latest version is below; call recall_memory("${snapId}") to view or revert]`;
    } else {
      seenTargets.add(dedupeKey);
    }
  }

  return out;
}

function truncateSchemaDescriptions(node, maxLen = 160) {
  if (Array.isArray(node)) return node.map((n) => truncateSchemaDescriptions(n, maxLen));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'description' && typeof v === 'string' && v.length > maxLen) {
      out[k] = `${v.slice(0, maxLen)}...`;
    } else {
      out[k] = truncateSchemaDescriptions(v, maxLen);
    }
  }
  return out;
}

function summarizeAndArchiveChunk(olderMessages, persist = true) {
  const filesTouched = new Set();
  const commandsRun = new Set();
  const errorsSeen = new Set();
  const toolsUsed = new Set();
  let firstGoal = '';

  for (const msg of olderMessages) {
    if (msg?.role === 'user' && !firstGoal && typeof msg.content === 'string') {
      firstGoal = msg.content.trim().replace(/\s+/g, ' ').slice(0, 120);
    }
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const fn = tc.function?.name;
        if (fn) toolsUsed.add(fn);
        const target = extractToolTargetKey(fn, tc.function?.arguments);
        if (target) filesTouched.add(target);
        if (fn && fn.includes('run_command')) {
          try {
            const parsed = JSON.parse(tc.function?.arguments || '{}');
            if (parsed.command) commandsRun.add(String(parsed.command).slice(0, 60));
          } catch { }
        }
      }
    }
    if (msg?.role === 'tool' && typeof msg.content === 'string') {
      const errMatch = msg.content.match(/(?:Error|Exception|ECONNREFUSED|404|429|500|503|FAILED)[^\n]{0,60}/i);
      if (errMatch) errorsSeen.add(errMatch[0].trim());
    }
  }

  const key = firstGoal.slice(0, 24) || 'chat';
  const snapshot = {
    kind: 'mem',
    key,
    content: olderMessages,
    meta: {
      goal: firstGoal,
      files: Array.from(filesTouched),
      commands: Array.from(commandsRun),
      errors: Array.from(errorsSeen),
      tools: Array.from(toolsUsed),
      messageCount: olderMessages.length
    }
  };
  const safeKey = String(key).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 28) || 'item';
  const chunkId = persist ? saveSnapshot(snapshot) : `mem_${safeKey}_000000`;

  const parts = [`[${chunkId}`];
  if (filesTouched.size > 0) parts.push(`files: ${Array.from(filesTouched).slice(0, 6).join(', ')}`);
  if (commandsRun.size > 0) parts.push(`cmds: ${Array.from(commandsRun).slice(0, 3).join('; ')}`);
  if (errorsSeen.size > 0) parts.push(`errs: ${Array.from(errorsSeen).slice(0, 2).join('; ')}`);
  if (firstGoal) parts.push(`goal: "${firstGoal}"`);
  parts.push(`turns: ${olderMessages.length}] — Call recall_memory("${chunkId}") if you need full details.`);

  return parts.join(' | ');
}

function isPlanApprovalText(text = '') {
  const t = String(text).trim().toLowerCase();
  if (!t || t.length > 60) return false;
  return /^(\/build|yes|ok|okay|yep|sure|go ahead|do it|proceed|continue|approved?|run it|build it)[.! ]*$/.test(t);
}

/**
 * When the user approves a generated plan ("yes" / "/build" / "go ahead"),
 * archive all earlier exploration turns and keep only system + archived index + the plan + approval.
 */
function compactPlanHandoff(messages) {
  const systemMsgs = messages.filter((m) => m?.role === 'system');
  const nonSystem = messages.filter((m) => m?.role !== 'system');
  if (nonSystem.length < 4) return messages;

  const lastUser = nonSystem[nonSystem.length - 1];
  const prevAssistant = nonSystem[nonSystem.length - 2];
  if (
    lastUser?.role !== 'user' ||
    typeof lastUser.content !== 'string' ||
    !isPlanApprovalText(lastUser.content)
  ) {
    return messages;
  }

  if (
    prevAssistant?.role !== 'assistant' ||
    Array.isArray(prevAssistant.tool_calls) ||
    typeof prevAssistant.content !== 'string' ||
    prevAssistant.content.trim().length < 120
  ) {
    return messages;
  }

  const older = nonSystem.slice(0, -2);
  if (older.length === 0) return messages;

  const indexLine = summarizeAndArchiveChunk(older);
  return [
    ...systemMsgs,
    { role: 'user', content: `[APPROVED PLAN HANDOFF — prior exploration archived]\n${indexLine}` },
    prevAssistant,
    lastUser
  ];
}

/**
 * Applies token-saving optimizations:
 * 1. On-demand tool filtering (keeps core tools, defers rare tools unless mentioned/used)
 * 2. Follow-up system boilerplate trimming
 * 3. Duplicate Read & old Write snapshot archiving
 * 4. Per-model context compaction is applied by the router after model selection.
 */
export function applySmartTokenSaver(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  const beforeTokens = estimateTokens(payload);
  const out = chunkUserFiles(payload);

  const messages = Array.isArray(out.messages) ? out.messages : [];
  const latestUserText = getLatestUserText(messages);
  const recentlyUsedTools = getRecentlyUsedToolNames(messages);
  // Clients that manage their own prompt (Kairo) also manage their own mode and context: a "/plan"
  // in their text or a short "continue" must not switch the shared mode or archive their history.
  const ownsContext = options.preservePrompt === true;

  // Detect /build, /plan or /teach slash commands in the latest user message
  if (ownsContext) { /* the client's mode buttons decide */ }
  else if (!options.modeOverride && /(^|\s)\/build(\s|$)/i.test(latestUserText)) {
    setMode('build');
  } else if (!options.modeOverride && /(^|\s)\/plan(\s|$)/i.test(latestUserText)) {
    setMode('plan');
  } else if (!options.modeOverride && /(^|\s)\/teach(\s|$)/i.test(latestUserText)) {
    setMode('teach');
  }
  const activeMode = options.modeOverride || getMode();
  // Clients that build their own agent prompt (e.g. Studio Index Coder) opt out of
  // prompt rewriting: truncated tool descriptions, compacted system prompts and
  // injected mode notes that reference tools the client doesn't have make models
  // pick the wrong tool and send invalid arguments.
  const preservePrompt = options.preservePrompt === true;
  // Clients with their own long agent prompt and tool guide (Claude Desktop / Claude Code): keep all
  // of it. Cutting it removed how to search, when to ask and how to check the work.
  const keepClientPrompt = preservePrompt || options.keepClientPrompt === true;

  // 1. On-Demand Tool Filtering + Plan/Build Mode Enforcement
  const deferredNames = [];
  if (Array.isArray(out.tools) && !preservePrompt) {
    const needsWeb = /https?:\/\/|search|google|web|link|url|site|website|fetch|look up|find online/.test(latestUserText);
    const needsVisual = /screenshot|artifact|preview|widget|ui|layout|color/.test(latestUserText);
    const needsBg = /stop|kill|background|server|port|running/.test(latestUserText);

    const filteredTools = out.tools.filter((t) => {
      const name = t?.function?.name || t?.name || '';
      const mode = isDeferredTool(name);
      if (mode === 'always_strip') return false;

      // In Plan Mode, block write/edit/execute/artifact-creation tools so AI cannot modify files or waste tokens on build schemas
      if ((activeMode === 'plan' || activeMode === 'teach') && (
        name === 'Write' || name === 'Edit' ||
        name.endsWith('write_file') || name.endsWith('edit_file') ||
        name.endsWith('run_command') ||
        name.includes('create_artifact') || name.includes('update_artifact') || name.includes('present_files') ||
        name.includes('backgzs round') ||
        name.endsWith('supabase_change') || name.endsWith('supabase_undo')
      )) {
        return false;
      }

      if (mode === 'keep') return true;
      if (recentlyUsedTools.has(name)) return true;
      if ((name.includes('search') || name.includes('fetch') || name.includes('WebSearch')) && needsWeb) return true;
      if ((name.includes('screenshot') || name.includes('widget')) && needsVisual) return true;
      if (name.includes('background') && needsBg) return true;

      deferredNames.push(name);
      return false;
    });

    if (filteredTools.length > 0) {
      out.tools = filteredTools.map((t) => {
        if (!t?.function || keepClientPrompt) return t;
        const desc = typeof t.function.description === 'string' && t.function.description.length > 160
          ? `${t.function.description.slice(0, 160)}...`
          : t.function.description;
        return {
          ...t,
          function: {
            ...t.function,
            description: desc,
            parameters: t.function.parameters ? truncateSchemaDescriptions(t.function.parameters, 160) : undefined
          }
        };
      });
    } else {
      delete out.tools;
      delete out.tool_choice;
    }
  }

  // Inject compact Mode instruction + 1-line deferred tool catalog
  const hasSetMode = Array.isArray(payload.tools) && payload.tools.some((t) => (t?.function?.name || t?.name || '').endsWith('set_mode'));
  const modeNote = options.stagePlan && activeMode === 'build'
    ? `[BUILD MODE ACTIVE: Execute the approved plan step-by-step.\n${CHECK_RULE}]`
    : activeMode === 'teach'
    ? '[TEACH MODE ACTIVE: The user wants to understand. Read the relevant code first, then teach: the big idea in plain words, define each new term, use their real code (path:line), explain both sides of any before/after, trace what happens step by step, answer the likely next question, and end with one short check question. For "how do we implement it", walk through the current code, each change and why, without editing anything. Do NOT edit files or run commands that change anything.]'
    : activeMode === 'plan'
    ? `[PLAN MODE ACTIVE: Present a clear step-by-step plan and ask clarifying questions. Do NOT edit files or run commands until the user types /build.\n${ASK_RULE}\n${SEARCH_RULE}]`
    : `[BUILD MODE ACTIVE: how to work\n${ASK_RULE}\n${SEARCH_RULE}\n- Do what was asked. If a tool or command is blocked or denied, tell the user plainly what was blocked and why, and ask how to go on; do not quietly hand over something different from what they asked for.\n${CHECK_RULE}\n- Report: what you did, what you ran and its result, and anything the user must do. Never claim you ran or checked something you did not.${hasSetMode ? '\n- Once ALL steps are completely finished and verified, call set_mode("plan") to return to Plan Mode before any new task.' : ''}]`;
  const catalogNote = deferredNames.length > 0
    ? `\n[Other available tools loaded on demand when mentioned: ${deferredNames.join(', ')}]`
    : '';
  const gatewayDirective = `${modeNote}${catalogNote}`;

  if (Array.isArray(out.messages) && !preservePrompt) {
    const sysIdx = out.messages.findIndex((m) => m?.role === 'system');
    if (sysIdx >= 0 && typeof out.messages[sysIdx].content === 'string') {
      out.messages[sysIdx] = {
        ...out.messages[sysIdx],
        content: `${gatewayDirective}\n\n${out.messages[sysIdx].content}`
      };
    } else {
      out.messages = [{ role: 'system', content: gatewayDirective }, ...out.messages];
    }
  }

  // 2. Follow-up system prompt boilerplate compaction (after turn 2)
  if (!keepClientPrompt && Array.isArray(out.messages) && out.messages.length > 4) {
    out.messages = out.messages.map((m) => {
      if (m?.role === 'system' && typeof m.content === 'string' && m.content.length > 2200) {
        return {
          ...m,
          content: `${m.content.slice(0, 1800)}\n[...repetitive instructions compacted on follow-up turn]`
        };
      }
      return m;
    });
  }

  // 3. Duplicate Read & old Write snapshot archiving
  if (Array.isArray(out.messages)) {
    out.messages = compactDuplicateReadsAndOldWrites(out.messages);
    if (!ownsContext) out.messages = compactPlanHandoff(out.messages);
  }

  const afterTokens = estimateTokens(out);
  const saved = Math.max(0, beforeTokens - afterTokens);
  tokenMetrics.requestsOptimized += 1;
  tokenMetrics.totalTokensSaved += saved;

  return out;
}

export function fitPayloadToContext(payload, maxInputTokens, archiveMessages = summarizeAndArchiveChunk) {
  const out = structuredClone(payload);
  const estimateInput = (value) => estimateTokens({ messages: value.messages || [], tools: value.tools || [] });
  const originalEstimate = estimateInput(out);
  if (maxInputTokens === null || maxInputTokens === undefined || !Number.isFinite(maxInputTokens)) {
    return { fits: true, payload: out, estimatedTokens: originalEstimate, inputBudget: maxInputTokens ?? null };
  }
  if (originalEstimate <= maxInputTokens) return { fits: true, payload: out, estimatedTokens: originalEstimate, inputBudget: maxInputTokens };

  const messages = Array.isArray(out.messages) ? out.messages : [];
  const systemMessages = messages.filter((m) => m?.role === 'system');
  const conversation = messages.filter((m) => m?.role !== 'system');
  let latestUser = -1;
  for (let i = conversation.length - 1; i >= 0; i--) {
    if (conversation[i]?.role === 'user') { latestUser = i; break; }
  }
  if (latestUser <= 0) {
    return { fits: false, payload: out, estimatedTokens: originalEstimate, inputBudget: maxInputTokens };
  }

  const cutPoints = [];
  for (let i = 1; i <= latestUser; i++) {
    if (conversation[i]?.role === 'user') cutPoints.push(i);
  }
  if (cutPoints.at(-1) !== latestUser) cutPoints.push(latestUser);

  for (const cutPoint of cutPoints) {
    const older = conversation.slice(0, cutPoint);
    if (!older.length) continue;
    const recent = conversation.slice(cutPoint);
    const preview = archiveMessages(older, false);
    const candidate = {
      ...out,
      messages: [...systemMessages, { role: 'user', content: `[ARCHIVED MEMORY INDEX]\n${preview}` }, ...recent]
    };
    if (estimateInput(candidate) > maxInputTokens) continue;

    const indexLine = archiveMessages(older);
    candidate.messages = [...systemMessages, { role: 'user', content: `[ARCHIVED MEMORY INDEX]\n${indexLine}` }, ...recent];
    const estimatedTokens = estimateInput(candidate);
    if (estimatedTokens <= maxInputTokens) {
      return { fits: true, payload: candidate, estimatedTokens, inputBudget: maxInputTokens };
    }
  }

  return { fits: false, payload: out, estimatedTokens: originalEstimate, inputBudget: maxInputTokens };
}
