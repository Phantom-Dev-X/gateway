#!/usr/bin/env node
/**
 * Smart Edit Wrapper - Makes edit_file reliable by using AST parsing
 * Usage: node smart-edit.js <file> <json-path> <new-value>
 * Example: node smart-edit.js package.json scripts.git "git reset --hard && git pull"
 */

import fs from 'fs';
import path from 'path';

async function main() {
  const [,, filePath, jsonPath, newValue] = process.argv;
  
  if (!filePath || !jsonPath || newValue === undefined) {
    console.error('Usage: node smart-edit.js <file> <json-path> <new-value>');
    console.error('Example: node smart-edit.js package.json scripts.git "git reset --hard && git pull"');
    process.exit(1);
  }

  const fullPath = path.resolve(filePath);
  const content = fs.readFileSync(fullPath, 'utf-8');
  const sha256 = await hash(content);
  
  // Parse JSON with position tracking
  const ast = parseWithPositions(content);
  
  // Navigate to target node
  const target = navigate(ast, jsonPath.split('.'));
  if (!target) {
    console.error(`Path not found: ${jsonPath}`);
    process.exit(1);
  }

  // Get exact source text for the target node
  const targetText = content.slice(target.start, target.end);
  
  // Build replacement
  const replacement = buildReplacement(target, newValue, content);
  
  // Find line range
  const startLine = getLineNumber(content, target.start);
  const endLine = getLineNumber(content, target.end);
  
  // Output edit_file parameters
  console.log(JSON.stringify({
    path: filePath,
    target: targetText,
    replacement,
    start_line: startLine,
    end_line: endLine,
    expected_sha256: sha256
  }, null, 2));
}

function parseWithPositions(json) {
  // Simple JSON parser that tracks start/end positions
  let pos = 0;
  
  function parseValue() {
    const start = pos;
    skipWhitespace();
    
    if (json[pos] === '{') return parseObject(start);
    if (json[pos] === '[') return parseArray(start);
    if (json[pos] === '"') return parseString(start);
    if (json[pos] === 't' || json[pos] === 'f') return parseBoolean(start);
    if (json[pos] === 'n') return parseNull(start);
    return parseNumber(start);
  }
  
  function parseObject(start) {
    const node = { type: 'object', start, children: {}, end: 0 };
    pos++; // skip {
    skipWhitespace();
    
    while (json[pos] !== '}') {
      const keyStart = pos;
      const key = parseString(keyStart).value;
      skipWhitespace();
      pos++; // skip :
      skipWhitespace();
      const value = parseValue();
      node.children[key] = value;
      skipWhitespace();
      if (json[pos] === ',') pos++;
      skipWhitespace();
    }
    node.end = pos + 1;
    pos++;
    return node;
  }
  
  function parseArray(start) {
    const node = { type: 'array', start, items: [], end: 0 };
    pos++; // skip [
    skipWhitespace();
    
    while (json[pos] !== ']') {
      node.items.push(parseValue());
      skipWhitespace();
      if (json[pos] === ',') pos++;
      skipWhitespace();
    }
    node.end = pos + 1;
    pos++;
    return node;
  }
  
  function parseString(start) {
    pos++; // skip opening "
    const valueStart = pos;
    while (json[pos] !== '"') {
      if (json[pos] === '\\') pos += 2;
      else pos++;
    }
    const value = json.slice(valueStart, pos);
    pos++; // skip closing "
    return { type: 'string', start, end: pos, value };
  }
  
  function parseNumber(start) {
    const numStart = pos;
    while (/[\d\.\-\+eE]/.test(json[pos])) pos++;
    return { type: 'number', start, end: pos, value: json.slice(numStart, pos) };
  }
  
  function parseBoolean(start) {
    if (json.slice(pos, pos + 4) === 'true') { pos += 4; return { type: 'boolean', start, end: pos, value: true }; }
    if (json.slice(pos, pos + 5) === 'false') { pos += 5; return { type: 'boolean', start, end: pos, value: false }; }
    throw new Error('Invalid boolean');
  }
  
  function parseNull(start) {
    if (json.slice(pos, pos + 4) === 'null') { pos += 4; return { type: 'null', start, end: pos, value: null }; }
    throw new Error('Invalid null');
  }
  
  function skipWhitespace() {
    while (/\s/.test(json[pos])) pos++;
  }
  
  return parseValue();
}

function navigate(node, pathParts) {
  let current = node;
  for (const part of pathParts) {
    if (current.type === 'object' && current.children[part]) {
      current = current.children[part];
    } else if (current.type === 'array' && !isNaN(part)) {
      current = current.items[parseInt(part)];
    } else {
      return null;
    }
  }
  return current;
}

function buildReplacement(target, newValue, content) {
  // For string values, replace just the string content (keep quotes)
  if (target.type === 'string') {
    const before = content.slice(target.start, target.start + 1); // opening quote
    const after = content.slice(target.end - 1, target.end); // closing quote
    return before + escapeJsonString(newValue) + after;
  }
  // For other types, replace entire node
  return JSON.stringify(newValue, null, 2).replace(/\n/g, '\n  ');
}

function escapeJsonString(str) {
  return str.replace(/[\"\\]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
}

function getLineNumber(content, index) {
  return content.slice(0, index).split('\n').length;
}

async function hash(str) {
  const msgBuffer = new TextEncoder().encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

main().catch(console.error);