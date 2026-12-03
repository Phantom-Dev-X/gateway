import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/chunks');
const MAX_CHARS = 8000;
const MAX_LINES = 100;
const WORD = /[\p{L}\p{N}_$]+/gu;

function pathFor(id) {
  if (!/^file_[a-f0-9]{32}$/.test(String(id))) throw new Error('Invalid fileId');
  return path.join(DIR, `${id}.json`);
}
function words(s) { return [...new Set((s.toLowerCase().match(WORD) || []))]; }
function symbols(s) {
  return [...s.matchAll(/(?:^|\n)\s*(?:(?:export|default|async|public|private|static)\s+)*(?:function|class|interface|type|const|let|def|fn|struct|enum)\s+([\w$]+)|(?:^|\n)\s{0,3}#{1,6}\s+([^\n]+)/g)]
    .map(m => (m[1] || m[2]).trim().slice(0, 80)).slice(0, 12);
}

export function saveFileChunks(content, filename = 'pasted-file') {
  if (typeof content !== 'string') throw new Error('File content must be text');
  const fileId = `file_${crypto.createHash('sha256').update(String(filename)).update('\0').update(content).digest('hex').slice(0, 32)}`;
  const filePath = pathFor(fileId);
  if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const lines = content.split('\n');
  const chunks = [];
  let current = '', start = 1, end = 1, lineCount = 0;
  const flush = () => {
    if (!current) return;
    chunks.push({ number: chunks.length + 1, startLine: start, endLine: end, text: current,
      symbols: symbols(current), keywords: words(current).filter(w => w.length <= 64).slice(0, 12) });
    current = ''; lineCount = 0;
  };
  // Preserve exact text, including newlines; long single lines may span multiple chunks.
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] + (i < lines.length - 1 ? '\n' : '');
    while (line.length) {
      if (lineCount >= MAX_LINES || current.length >= MAX_CHARS) flush();
      if (!current) start = i + 1;
      const take = Math.min(line.length, MAX_CHARS - current.length);
      current += line.slice(0, take); line = line.slice(take); end = i + 1;
      if (!line.length) lineCount++;
      if (current.length >= MAX_CHARS) flush();
    }
  }
  flush();
  const inverted = Object.create(null);
  for (const chunk of chunks) for (const word of words(chunk.text)) (inverted[word] ||= []).push(chunk.number);
  const result = { fileId, filename: String(filename).slice(0, 200), totalLines: lines.length, totalChunks: chunks.length, chunks, inverted };
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(result), { mode: 0o600 });
  return result;
}

export function getFile(fileId) {
  const filePath = pathFor(fileId);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function searchFileChunks({ fileId, chunk, query, line } = {}) {
  const file = getFile(fileId);
  if (!file) return null;
  let chunks = file.chunks;
  if (chunk !== undefined) {
    if (!Number.isInteger(Number(chunk)) || Number(chunk) < 1) throw new Error('chunk must be a positive integer');
    chunks = chunks.filter(c => c.number === Number(chunk));
  }
  if (line !== undefined) {
    if (!Number.isInteger(Number(line)) || Number(line) < 1) throw new Error('line must be a positive integer');
    chunks = chunks.filter(c => c.startLine <= Number(line) && c.endLine >= Number(line));
  }
  if (query) {
    const needle = String(query).toLowerCase();
    const matched = new Set();
    if (needle.length <= MAX_CHARS && /^[\p{L}\p{N}_$]+$/u.test(needle)) {
      // Token dictionary avoids loading and scanning every chunk for identifier searches.
      for (const [word, nums] of Object.entries(file.inverted)) {
        if (word.includes(needle)) for (const n of nums) matched.add(n);
      }
      // A very long identifier can cross a chunk boundary.
      for (let i = 0; i + 1 < file.chunks.length; i++) {
        const left = needle.length > 1 ? file.chunks[i].text.toLowerCase().slice(-(needle.length - 1)) : '';
        const right = file.chunks[i + 1].text.toLowerCase().slice(0, needle.length - 1);
        const joined = left + right;
        let pos = joined.indexOf(needle);
        while (pos !== -1) {
          if (pos < left.length && pos + needle.length > left.length) { matched.add(i + 1); matched.add(i + 2); }
          pos = joined.indexOf(needle, pos + 1);
        }
      }
    } else {
      // Phrase search includes matches crossing boundaries, even across newlines.
      const full = file.chunks.map(c => c.text).join('').toLowerCase();
      const ranges = []; let at = 0;
      while ((at = full.indexOf(needle, at)) !== -1) { ranges.push([at, at + needle.length]); at += Math.max(1, needle.length); }
      let offset = 0;
      for (const c of file.chunks) { const end = offset + c.text.length; if (ranges.some(([a,b]) => a < end && b > offset)) matched.add(c.number); offset = end; }
    }
    chunks = chunks.filter(c => matched.has(c.number));
  }
  return { fileId, filename: file.filename, totalLines: file.totalLines, totalChunks: file.totalChunks, chunks };
}

function summary(file) {
  const entries = file.chunks.slice(0, 30).map(c => `#${c.number} L${c.startLine}-${c.endLine} ${[...c.symbols, ...c.keywords.slice(0, 5)].join(', ')}`);
  return `[Indexed file: ${file.filename}; fileId=${file.fileId}; ${file.totalLines} lines; ${file.totalChunks} chunks. Use recall_memory query "file:${file.fileId} all" for a one-call full read when it fits, id "chunk_${file.fileId}_N" for a specific chunk, or query "file:${file.fileId} YOUR SEARCH" for matching content. Index is a preview, not exhaustive; search for any phrase or line.]\n${entries.join('\n')}${file.totalChunks > 30 ? '\n[Remaining chunk summaries omitted; search or retrieve by number.]' : ''}`;
}
function large(s) { return s.length > 4000 || s.split('\n').length > 150; }
function chunkText(text) {
  const replaced = text.replace(/(^|\n)(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n\2(?=\n|$)/g, (whole, prefix, fence, label, content) => {
    if (!large(content)) return whole;
    return prefix + summary(saveFileChunks(content, label.trim() || 'code-block'));
  });
  // Without an explicit file boundary, the long text may contain the user's only instructions.
  // Keep it intact rather than silently replacing the entire message with an index.
  return replaced;
}
function decodeTextData(data) {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(data);
  if (!match) return null;
  const type = (match[1] || '').toLowerCase();
  if (type && !type.startsWith('text/') && !/json|javascript|xml|yaml|typescript/.test(type) && type !== 'application/octet-stream') return null;
  try {
    if (match[2] && (!/^[A-Za-z0-9+/]*={0,2}$/.test(match[3]) || match[3].length % 4 === 1)) return null;
    const text = match[2] ? new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(match[3], 'base64')) : decodeURIComponent(match[3]);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return null;
    return text;
  } catch { return null; }
}
export function chunkUserFiles(payload) {
  const canRecall = Array.isArray(payload.tools) && payload.tools.some(t => /(?:^|__)recall_memory$/.test(t?.function?.name || t?.name || ''));
  if (!Array.isArray(payload.messages)) return payload;
  return { ...payload, messages: payload.messages.map(m => {
    if (m?.role !== 'user') return m;
    if (typeof m.content === 'string') return canRecall ? { ...m, content: chunkText(m.content) } : m;
    if (!Array.isArray(m.content)) return m;
    return { ...m, content: m.content.map(part => {
      if (part?.type === 'text' && typeof part.text === 'string') return canRecall ? { ...part, text: chunkText(part.text) } : part;
      if (part?.type !== 'file') return part;
      const file = part.file || part;
      const text = typeof file.text === 'string' ? file.text : typeof file.file_data === 'string' ? decodeTextData(file.file_data) : null;
      if (text === null) throw new Error('Unsupported or inaccessible file attachment. Send its UTF-8 text or use a supported image format.');
      return { type: 'text', text: canRecall && large(text) ? summary(saveFileChunks(text, file.filename || 'attachment')) : `[File: ${file.filename || 'attachment'}]\n${text}` };
    }) };
  }) };
}
