import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.resolve(__dirname, '../data/config.json');
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { recallMemory } from '../src/utils/memoryArchive.js';
import { searchFileChunks } from '../src/utils/fileChunker.js';
import { recallImage, recallImageNote, listImageNotes, imageInspectionStatus, findImages, inspectImage } from '../src/utils/imageArchive.js';
import { setMode } from '../src/utils/modeState.js';

const GATEWAY_URL = process.env.GATEWAY_URL || 'http://localhost:4000';
const MAX_SINGLE_FILE_RECALL_CHARS = 1_000_000;
const backgroundJobs = new Map();

const TOOLS = [
  {
    name: 'ask_opus',
    description: 'Send an architecture, complex reasoning, or hard debugging prompt to the OPUS intelligence group with automatic failover.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The prompt or question to send.' },
        system: { type: 'string', description: 'Optional system instruction.' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'ask_sonnet',
    description: 'Send an everyday coding, React, Tailwind, or Supabase prompt to the SONNET intelligence group with automatic failover.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The prompt or question to send.' },
        system: { type: 'string', description: 'Optional system instruction.' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'ask_haiku',
    description: 'Send a fast, simple task or quick transformation prompt to the HAIKU intelligence group with automatic failover.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The prompt or question to send.' },
        system: { type: 'string', description: 'Optional system instruction.' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'run_command',
    description: 'Execute a Windows PowerShell command in a project directory (e.g. npm install, npm run build, git status). Set background=true for long-running dev servers like "npm run dev" (Vite) to capture the startup localhost URL without hanging.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The PowerShell command to run (e.g. "npm install" or "npm run dev").' },
        cwd: { type: 'string', description: 'Absolute path to the working directory where the command should run.' },
        background: { type: 'boolean', description: 'Set true for dev servers (e.g. npm run dev / vite) that keep running.' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds for foreground commands (default 120000).' }
      },
      required: ['command']
    }
  },
  {
    name: 'list_background_commands',
    description: 'List currently running background dev servers / commands started by run_command.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'stop_background_command',
    description: 'Stop a running background dev server / command by jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'The jobId returned by run_command when background=true.' }
      },
      required: ['jobId']
    }
  },
  {
    name: 'web_search',
    description: 'Search the web using headless Microsoft Edge (zero tokens), with automatic Google Search Grounding fallback. Set force_google=true if the user says results are unrelated.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        max_results: { type: 'number', description: 'Maximum results to return (default 5).' },
        force_google: { type: 'boolean', description: 'Set true to bypass browser search and use Google Search Grounding directly.' }
      },
      required: ['query']
    }
  },
  {
    name: 'fetch_url',
    description: 'Fetch and read a webpage (including JavaScript-rendered React/Vite sites) using headless Microsoft Edge, and optionally capture a screenshot so you can visually see its colors and layout.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http/https URL to inspect.' },
        screenshot: { type: 'boolean', description: 'Set true (default true) to capture a screenshot and analyze its visual layout, colors, and typography using Gemini Vision.' }
      },
      required: ['url']
    }
  },
  {
    name: 'recall_memory',
    description: 'Retrieve an archived snapshot, conversation memory, indexed file chunk, or cached image description. For indexed files, query file:<fileId> all for a one-call full read when it fits, or file:<fileId> <phrase> to search. Use images:keyword to find indexed images.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Exact snapshot or memory chunk ID (e.g. snap_App_jsx_a1b2c3 or mem_chat_123456).' },
        query: { type: 'string', description: 'Optional archive search, or file:<fileId> <phrase> / file:<fileId> line:<number> for indexed files.' }
      }
    }
  },
  {
    name: 'inspect_image',
    description: 'Request user permission to re-analyze a stored original image when its cached description lacks a specific detail. A new vision request costs quota; cached results do not.',
    inputSchema: { type: 'object', properties: { imageId: { type: 'string' }, question: { type: 'string' }, reason: { type: 'string', description: 'Explain what the cached description lacks and why another look is needed.' } }, required: ['imageId', 'question', 'reason'] }
  },
  {
    name: 'set_mode',
    description: 'Switch gateway mode between "plan" and "build". Call set_mode("plan") automatically once all steps of a build are finished.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['plan', 'build'], description: 'Target mode: "plan" or "build".' }
      },
      required: ['mode']
    }
  }
];

const TOOL_TO_GROUP = {
  ask_opus: 'OPUS',
  ask_sonnet: 'SONNET',
  ask_haiku: 'HAIKU'
};

function runForegroundCommand(command, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let output = '';
    const append = (chunk) => {
      if (output.length < 30000) {
        output += chunk.toString('utf8');
      }
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
    }, timeoutMs);

function cleanTerminalOutput(raw = '') {
  const noAnsi = raw.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
  const lines = noAnsi.split(/\r?\n/);
  if (lines.length <= 100) return noAnsi.trim() || '(no output)';
  const head = lines.slice(0, 20).join('\n');
  const tail = lines.slice(-45).join('\n');
  return `${head}\n\n... [${lines.length - 65} noisy lines trimmed to save tokens] ...\n\n${tail}`.trim();
}

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        timedOut,
        output: cleanTerminalOutput(output)
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        timedOut: false,
        output: `Failed to start command: ${err.message}`
      });
    });
  });
}

function runBackgroundCommand(command, cwd) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const jobId = `job_${crypto.randomBytes(3).toString('hex')}`;
    const job = {
      jobId,
      pid: child.pid,
      command,
      cwd,
      startedAt: new Date().toISOString(),
      output: '',
      exited: false,
      exitCode: null
    };
    backgroundJobs.set(jobId, job);

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(maxWaitTimer);
      resolve({
        status: job.exited ? 'exited_early' : 'running_in_background',
        jobId,
        pid: child.pid,
        cwd,
        exitCode: job.exitCode,
        output: job.output.trim() || '(started, no output yet)'
      });
    };

    const append = (chunk) => {
      const text = chunk.toString('utf8');
      if (job.output.length < 20000) {
        job.output += text;
      }
      // Resolve early as soon as Vite / Next / dev server prints its localhost URL
      if (/https?:\/\/(localhost|127\.0\.0\.1):\d+/i.test(job.output)) {
        setTimeout(finish, 400);
      }
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);

    child.on('close', (code) => {
      job.exited = true;
      job.exitCode = code;
      finish();
    });

    child.on('error', (err) => {
      job.exited = true;
      job.exitCode = 1;
      job.output += `\nError: ${err.message}`;
      finish();
    });

    const maxWaitTimer = setTimeout(finish, 4000);
  });
}

function findEdgeExe() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  return candidates.find((p) => fs.existsSync(p)) || 'msedge';
}

function runEdge(args, timeoutMs = 20000) {
  const tmpProfile = path.join(os.tmpdir(), `edge-mcp-${crypto.randomBytes(4).toString('hex')}`);
  const fullArgs = [
    '--headless=new',
    '--disable-gpu',
    `--user-data-dir=${tmpProfile}`,
    '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    ...args.filter((a) => a !== '--headless' && a !== '--disable-gpu')
  ];
  return new Promise((resolve) => {
    execFile(findEdgeExe(), fullArgs, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', error: err?.message });
    });
  });
}

function htmlToReadableText(html = '') {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function getActiveGeminiKeys() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const now = Date.now();
    return (cfg.keys || [])
      .filter((x) => x.providerId === 'gemini' && x.enabled && (
        x.status === 'Active' ||
        (x.status === 'Rate-Limited' && x.cooldownUntil && now >= x.cooldownUntil)
      ))
      .map((x) => x.apiKey);
  } catch {
    return [];
  }
}

async function describeScreenshotWithGemini(base64Png, url) {
  const keys = getActiveGeminiKeys();
  if (keys.length === 0) return 'Vision analysis skipped: no active Gemini key.';

  const prompt = [
    `Analyze this screenshot of ${url} in complete detail so a developer can recreate its exact look and feel.`,
    'Include:',
    '1. Exact color palette with estimated hex codes (page background, card/surface backgrounds, primary/secondary text, accent colors, borders, buttons).',
    '2. Typography (font styles: serif/sans/mono, heading sizes/weights, body text contrast).',
    '3. Page layout & section-by-section breakdown (navbar, hero, feature grids, cards, spacing, alignment, footer).',
    '4. UI component styling (button shapes, gradients, shadows, borders, badges, imagery/illustrations).',
    'Be thorough and specific.'
  ].join('\n');

  let lastErr = '';
  for (const apiKey of keys) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [
              { text: prompt },
              { inlineData: { mimeType: 'image/png', data: base64Png } }
            ]
          }],
          generationConfig: { maxOutputTokens: 4096 }
        })
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}: ${(await res.text()).slice(0, 150)}`;
        continue;
      }
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((p) => p.text || '').join('').trim();
      if (text) return text;
    } catch (err) {
      lastErr = err.message;
    }
  }
  return `Vision analysis unavailable (${lastErr || 'unknown error'}).`;
}

async function searchWithGeminiGrounding(query) {
  const keys = getActiveGeminiKeys();
  if (keys.length === 0) return null;

  for (const apiKey of keys) {
    for (const model of ['gemini-3-flash-preview', 'gemini-3.5-flash-lite']) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: `Search the web for: ${query}\nReturn a concise summary and list the exact websites/URLs found.` }] }],
            tools: [{ google_search: {} }],
            generationConfig: { maxOutputTokens: 1500 }
          })
        });
        if (!res.ok) continue;
        const data = await res.json();
        const candidate = data?.candidates?.[0];
        const answerText = (candidate?.content?.parts || []).map((p) => p.text || '').join('').trim();
        const chunks = candidate?.groundingMetadata?.groundingChunks || [];
        const links = chunks
          .filter((c) => c?.web?.uri)
          .map((c, i) => `${i + 1}. ${c.web.title || c.web.uri}\n   ${c.web.uri}`);

        if (answerText || links.length > 0) {
          return `${answerText}${links.length > 0 ? `\n\nSources:\n${links.join('\n')}` : ''}`.trim();
        }
      } catch {
        // try next
      }
    }
  }
  return null;
}

const server = new Server(
  {
    name: 'studio-index-gateway',
    version: '1.1.0'
  },
  {
    capabilities: {
      tools: {},
      prompts: {}
    }
  }
);

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      name: 'build',
      description: 'Switch gateway to BUILD mode and execute the approved plan step-by-step.'
    },
    {
      name: 'plan',
      description: 'Switch gateway to PLAN mode (read-only planning, no file edits or commands).'
    }
  ]
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const { name } = request.params;
  if (name === 'build') {
    setMode('build');
    return {
      description: 'Switched to BUILD mode',
      messages: [{
        role: 'user',
        content: { type: 'text', text: '/build Approved — please execute the plan step-by-step now.' }
      }]
    };
  }
  setMode('plan');
  return {
    description: 'Switched to PLAN mode',
    messages: [{
      role: 'user',
      content: { type: 'text', text: '/plan Please present a clear step-by-step plan before making any edits.' }
    }]
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === 'run_command') {
    const command = args?.command;
    if (!command || typeof command !== 'string') {
      return { isError: true, content: [{ type: 'text', text: 'Missing required string parameter: command' }] };
    }
    const cwd = typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
    if (!fs.existsSync(cwd)) {
      return { isError: true, content: [{ type: 'text', text: `Working directory does not exist: ${cwd}` }] };
    }

    if (args?.background) {
      const result = await runBackgroundCommand(command, cwd);
      return {
        isError: result.status === 'exited_early' && result.exitCode !== 0,
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
      };
    }

    const timeoutMs = typeof args?.timeout_ms === 'number' && args.timeout_ms > 0 ? args.timeout_ms : 120000;
    const result = await runForegroundCommand(command, cwd, timeoutMs);
    return {
      isError: result.exitCode !== 0,
      content: [{
        type: 'text',
        text: `Exit Code: ${result.exitCode}${result.timedOut ? ' (TIMED OUT)' : ''}\nCWD: ${cwd}\n\n${result.output}`
      }]
    };
  }

  if (name === 'list_background_commands') {
    const list = Array.from(backgroundJobs.values()).map((j) => ({
      jobId: j.jobId,
      pid: j.pid,
      command: j.command,
      cwd: j.cwd,
      exited: j.exited,
      exitCode: j.exitCode,
      recentOutput: j.output.slice(-1000)
    }));
    return {
      content: [{ type: 'text', text: JSON.stringify(list, null, 2) }]
    };
  }

  if (name === 'stop_background_command') {
    const job = backgroundJobs.get(args?.jobId);
    if (!job) {
      return { isError: true, content: [{ type: 'text', text: `Unknown jobId: ${args?.jobId}` }] };
    }
    await new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], () => resolve());
    });
    backgroundJobs.delete(args.jobId);
    return {
      content: [{ type: 'text', text: `Stopped background job ${args.jobId} (PID ${job.pid}).` }]
    };
  }

  if (name === 'web_search') {
    const query = args?.query;
    if (!query || typeof query !== 'string') {
      return { isError: true, content: [{ type: 'text', text: 'Missing required string parameter: query' }] };
    }
    const maxResults = Math.min(Math.max(1, Number(args?.max_results) || 5), 10);
    const forceGoogle = args?.force_google === true;

    try {
      if (!forceGoogle) {
        const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
        const edgeRes = await runEdge([
          '--virtual-time-budget=4500',
          '--dump-dom',
          searchUrl
        ]);
        const html = edgeRes.stdout || '';
        const results = [];
        const blockRegex = /<li class="b_algo"[\s\S]*?<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>([\s\S]*?)<\/li>/gi;
        let match;
        while ((match = blockRegex.exec(html)) && results.length < maxResults) {
          const href = match[1];
          const title = htmlToReadableText(match[2]);
          const snippet = htmlToReadableText(match[3]).slice(0, 220);
          if (href && title) {
            results.push({ title, url: href, snippet });
          }
        }
        if (results.length > 0) {
          return {
            content: [{
              type: 'text',
              text: results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`).join('\n\n')
            }]
          };
        }
      }

      const grounded = await searchWithGeminiGrounding(query);
      if (grounded) {
        return { content: [{ type: 'text', text: grounded }] };
      }

      return {
        isError: true,
        content: [{
          type: 'text',
          text: 'No search results found. Edge search may be unavailable or returned no matches; Gemini grounding may have no active key or may have failed. Check gateway configuration and try again.'
        }]
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `Search failed: ${err.message}` }] };
    }
  }

  if (name === 'fetch_url') {
    const url = args?.url;
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return { isError: true, content: [{ type: 'text', text: 'Please provide a valid http:// or https:// URL.' }] };
    }
    const wantScreenshot = args?.screenshot !== false;
    const tempShot = path.join(os.tmpdir(), `mcp-shot-${crypto.randomBytes(4).toString('hex')}.png`);

    const domRes = await runEdge([
      '--headless',
      '--disable-gpu',
      '--virtual-time-budget=4000',
      '--dump-dom',
      url
    ]);

    let text = domRes.stdout ? htmlToReadableText(domRes.stdout) : '';
    if (!text) {
      try {
        const fallback = await fetch(url);
        text = htmlToReadableText(await fallback.text());
      } catch (e) {
        text = `Failed to fetch URL: ${e.message}`;
      }
    }

    let visualDescription = null;
    if (wantScreenshot) {
      await runEdge([
        '--headless',
        '--disable-gpu',
        '--window-size=1440,900',
        '--virtual-time-budget=4000',
        `--screenshot=${tempShot}`,
        url
      ]);
      if (fs.existsSync(tempShot)) {
        const b64 = fs.readFileSync(tempShot).toString('base64');
        fs.unlinkSync(tempShot);
        visualDescription = await describeScreenshotWithGemini(b64, url);
      }
    }

    const sections = [
      `URL: ${url}`,
      `Rendered Text:\n${text.slice(0, 15000)}`
    ];
    if (visualDescription) {
      sections.push(`Visual Design & Layout Analysis (via Gemini 3 Flash Vision):\n${visualDescription}`);
    }

    return {
      content: [{
        type: 'text',
        text: sections.join('\n\n---\n\n')
      }]
    };
  }

  if (name === 'inspect_image') {
    try {
      const reason = String(args?.reason || '').trim();
      if (!reason || reason.length > 1000) throw new Error('A clear reason is required (1–1000 characters).');
      const status = imageInspectionStatus(args?.imageId, args?.question);
      if (!status.cached) {
        if (!server.getClientCapabilities()?.elicitation?.form) {
          return { isError: true, content: [{ type: 'text', text: 'This client cannot request user permission; image was not re-sent. Use the VS Code extension approval card or an MCP client with form elicitation.' }] };
        }
        const reply = await server.elicitInput({ mode: 'form',
          message: `The AI wants to send image "${status.filename}" to ${status.provider} again. Reason: ${reason}\nSpecific question: ${String(args.question).slice(0, 1000)}\nThis may use additional quota. Allow?`,
          requestedSchema: { type: 'object', properties: { approve: { type: 'boolean', title: 'Allow image re-inspection' } }, required: ['approve'] }
        });
        if (reply.action !== 'accept' || reply.content?.approve !== true) {
          return { isError: true, content: [{ type: 'text', text: 'User did not approve. Image was not re-sent.' }] };
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify(await inspectImage(args?.imageId, args?.question, { approved: !status.cached, reason })) }] };
    } catch (err) { return { isError: true, content: [{ type: 'text', text: err.message }] }; }
  }

  if (name === 'recall_memory') {
    try {
      if (/^image_[a-f0-9]{64}_note_[a-f0-9]{64}$/.test(args?.id || '')) {
        const note = recallImageNote(args.id);
        return note ? { content: [{ type: 'text', text: JSON.stringify(note) }] } : { isError: true, content: [{ type: 'text', text: 'Image note not found.' }] };
      }
      if (/^image_[a-f0-9]{64}$/.test(args?.id || '')) {
        const image = recallImage(args.id);
        return image ? { content: [{ type: 'text', text: JSON.stringify(image) }] } : { isError: true, content: [{ type: 'text', text: 'Image not found.' }] };
      }
      const notesMatch = /^image_notes:(image_[a-f0-9]{64})(?::(\d+))?$/.exec(args?.query || '');
      if (notesMatch) return { content: [{ type: 'text', text: JSON.stringify(listImageNotes(notesMatch[1], Number(notesMatch[2] || 0))) }] };
      if ((args?.query || '').startsWith('images:')) {
        return { content: [{ type: 'text', text: JSON.stringify(findImages(args.query.slice(7))) }] };
      }
      const idMatch = /^chunk_(file_[a-f0-9]{32})_(\d+)$/.exec(args?.id || '');
      const queryMatch = /^file:(file_[a-f0-9]{32})\s+([\s\S]+)$/.exec(args?.query || '');
      if (idMatch || queryMatch) {
        const queryText = queryMatch?.[2].trim();
        const readAll = !!queryMatch && queryText.toLowerCase() === 'all';
        const line = queryText && /^line:(\d+)$/.exec(queryText);
        const found = searchFileChunks(idMatch
          ? { fileId: idMatch[1], chunk: Number(idMatch[2]) }
          : readAll
            ? { fileId: queryMatch[1] }
            : { fileId: queryMatch[1], ...(line ? { line: Number(line[1]) } : { query: queryText }) });
        if (!found) return { isError: true, content: [{ type: 'text', text: 'File not found.' }] };
        const totalMatches = found.chunks.length;
        if (readAll) {
          const totalChars = found.chunks.reduce((total, chunk) => total + chunk.text.length, 0);
          if (totalChars > MAX_SINGLE_FILE_RECALL_CHARS) {
            return { isError: true, content: [{ type: 'text', text: `File is ${totalChars} characters; one-shot recall is limited to ${MAX_SINGLE_FILE_RECALL_CHARS}. Search or retrieve selected chunk IDs.` }] };
          }
          const { chunks, ...meta } = found;
          return { content: [{ type: 'text', text: JSON.stringify({ ...meta, fullText: true, content: chunks.map((chunk) => chunk.text).join('') }) }] };
        }
        const matchingChunkNumbers = found.chunks.slice(0, 100).map(chunk => chunk.number);
        found.chunks = found.chunks.slice(0, 3);
        return { content: [{ type: 'text', text: JSON.stringify({ ...found, totalMatches, matchingChunkNumbers, truncated: totalMatches > 3, numbersTruncated: totalMatches > 100 }) }] };
      }
    } catch (err) { return { isError: true, content: [{ type: 'text', text: err.message }] }; }
    const matches = recallMemory({ id: args?.id, query: args?.query });
    if (matches.length === 0) {
      return { content: [{ type: 'text', text: 'No matching archived snapshots or memory chunks found.' }] };
    }
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(matches, null, 2).slice(0, 24000)
      }]
    };
  }

  if (name === 'set_mode') {
    const updated = setMode(args?.mode);
    return {
      content: [{ type: 'text', text: `Gateway mode switched to ${updated.toUpperCase()}.` }]
    };
  }

  const group = TOOL_TO_GROUP[name];
  if (!group) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }]
    };
  }

  const prompt = args?.prompt;
  if (!prompt || typeof prompt !== 'string') {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Missing required string parameter: prompt' }]
    };
  }

  const messages = [];
  if (args?.system && typeof args.system === 'string') {
    messages.push({ role: 'system', content: args.system });
  }
  messages.push({ role: 'user', content: prompt });

  try {
    const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: group,
        messages,
        stream: false
      })
    });

    const data = await res.json();
    if (!res.ok) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: data?.error?.message || `Gateway returned HTTP ${res.status}`
        }]
      };
    }

    const text = data?.choices?.[0]?.message?.content || '(empty response)';
    return {
      content: [{ type: 'text', text }]
    };
  } catch (err) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `Failed to reach Studio Index AI Gateway at ${GATEWAY_URL}: ${err.message}`
      }]
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
