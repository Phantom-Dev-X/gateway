import { saveSnapshot } from './memoryArchive.js';
import { chunkUserFiles } from './fileChunker.js';
import { getMode, setMode } from './modeState.js';

const RECENT_KEEP_COUNT = 12;
const TOKEN_TRIGGER = 65000;

const tokenMetrics = {
  requestsOptimized: 0,
  totalTokensSaved: 0
};

export function getTokenStats() {
  return { ...tokenMetrics };
}

function estimateTokens(obj) {
  return Math.ceil(JSON.stringify(obj).length / 4);
}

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
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: JSON.stringify({
                file_path: targetKey || 'unknown',
                archived_id: snapId,
                note: 'Archived old Write payload; use recall_memory if needed.'
              })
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

function summarizeAndArchiveChunk(olderMessages) {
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

  const chunkId = saveSnapshot({
    kind: 'mem',
    key: firstGoal.slice(0, 24) || 'chat',
    content: olderMessages,
    meta: {
      goal: firstGoal,
      files: Array.from(filesTouched),
      commands: Array.from(commandsRun),
      errors: Array.from(errorsSeen),
      tools: Array.from(toolsUsed),
      messageCount: olderMessages.length
    }
  });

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
 * 4. B-Tree indexed memory archiving when chat exceeds TOKEN_TRIGGER
 */
export function applySmartTokenSaver(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  const beforeTokens = estimateTokens(payload);
  const out = chunkUserFiles(payload);

  const messages = Array.isArray(out.messages) ? out.messages : [];
  const latestUserText = getLatestUserText(messages);
  const recentlyUsedTools = getRecentlyUsedToolNames(messages);

  // Detect /build or /plan slash commands in the latest user message
  if (!options.modeOverride && /(^|\s)\/build(\s|$)/i.test(latestUserText)) {
    setMode('build');
  } else if (!options.modeOverride && /(^|\s)\/plan(\s|$)/i.test(latestUserText)) {
    setMode('plan');
  }
  const activeMode = options.modeOverride || getMode();

  // 1. On-Demand Tool Filtering + Plan/Build Mode Enforcement
  const deferredNames = [];
  if (Array.isArray(out.tools)) {
    const needsWeb = /https?:\/\/|search|google|web|link|url|site|website|fetch|look up|find online/.test(latestUserText);
    const needsVisual = /screenshot|artifact|preview|widget|ui|layout|color/.test(latestUserText);
    const needsBg = /stop|kill|background|server|port|running/.test(latestUserText);

    const filteredTools = out.tools.filter((t) => {
      const name = t?.function?.name || t?.name || '';
      const mode = isDeferredTool(name);
      if (mode === 'always_strip') return false;

      // In Plan Mode, block write/edit/execute/artifact-creation tools so AI cannot modify files or waste tokens on build schemas
      if (activeMode === 'plan' && (
        name === 'Write' || name === 'Edit' ||
        name.endsWith('write_file') || name.endsWith('edit_file') ||
        name.endsWith('run_command') ||
        name.includes('create_artifact') || name.includes('update_artifact') || name.includes('present_files') ||
        name.includes('backgzs round')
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
        if (!t?.function) return t;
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
  const modeNote = activeMode === 'plan'
    ? '[PLAN MODE ACTIVE: Present a clear step-by-step plan and ask clarifying questions. Do NOT edit files or run commands until the user types /build.]'
    : '[BUILD MODE ACTIVE: Execute the approved plan step-by-step. Once ALL steps are completely finished and verified, call set_mode("plan") to return to Plan Mode before any new task.]';
  const catalogNote = deferredNames.length > 0
    ? `\n[Other available tools loaded on demand when mentioned: ${deferredNames.join(', ')}]`
    : '';
  const gatewayDirective = `${modeNote}${catalogNote}`;

  if (Array.isArray(out.messages)) {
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
  if (out.messages.length > 4) {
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
    out.messages = compactPlanHandoff(out.messages);
  }

  // 4. B-Tree Indexed Memory Archiving if still above TOKEN_TRIGGER
  if (Array.isArray(out.messages) && estimateTokens(out.messages) > TOKEN_TRIGGER) {
    const systemMsgs = out.messages.filter((m) => m?.role === 'system');
    const nonSystem = out.messages.filter((m) => m?.role !== 'system');

    if (nonSystem.length > RECENT_KEEP_COUNT) {
      let splitIdx = nonSystem.length - RECENT_KEEP_COUNT;
      while (splitIdx > 0 && nonSystem[splitIdx]?.role === 'tool') {
        splitIdx--;
      }

      if (splitIdx > 0) {
        const older = nonSystem.slice(0, splitIdx);
        const recent = nonSystem.slice(splitIdx);
        const indexLine = summarizeAndArchiveChunk(older);

        out.messages = [
          ...systemMsgs,
          { role: 'user', content: `[ARCHIVED MEMORY INDEX]\n${indexLine}` },
          ...recent
        ];
      }
    }
  }

  const afterTokens = estimateTokens(out);
  const saved = Math.max(0, beforeTokens - afterTokens);
  tokenMetrics.requestsOptimized += 1;
  tokenMetrics.totalTokensSaved += saved;

  return out;
}
