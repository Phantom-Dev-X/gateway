/**
 * Symbol extraction: functions, classes, methods, types, routes and Markdown sections with their
 * line ranges. Regex + brace/indent matching per language family — no parser, no language server,
 * deterministic and fast enough to run on every save. Lines are 1-based.
 */

export type SymbolKind =
  | "function" | "method" | "class" | "interface" | "type" | "enum" | "struct" | "trait" | "impl"
  | "module" | "variable" | "route" | "section";

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  /** Enclosing class/impl/module name, for methods. */
  container?: string;
  /** The declaration line, trimmed. */
  signature: string;
}

type Family = "js" | "py" | "go" | "rust" | "jvm" | "c" | "ruby" | "php" | "md";

const FAMILY: Record<string, Family> = {
  ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js", ".ts": "js", ".tsx": "js", ".mts": "js", ".cts": "js", ".vue": "js", ".svelte": "js",
  ".py": "py", ".pyi": "py",
  ".go": "go",
  ".rs": "rust",
  ".java": "jvm", ".kt": "jvm", ".kts": "jvm", ".cs": "jvm", ".scala": "jvm", ".swift": "jvm", ".dart": "jvm",
  ".c": "c", ".h": "c", ".cc": "c", ".cpp": "c", ".cxx": "c", ".hpp": "c", ".hh": "c",
  ".rb": "ruby",
  ".php": "php",
  ".md": "md", ".mdx": "md", ".markdown": "md",
};

export function familyOf(rel: string): Family | undefined {
  const m = /\.[^./\\]+$/.exec(rel.toLowerCase());
  return m ? FAMILY[m[0]] : undefined;
}

const MAX_SYMBOLS = 4000;
const MAX_BLOCK = 6000;

const KEYWORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "catch", "try", "finally", "return", "throw", "new", "delete", "typeof", "instanceof",
  "function", "await", "yield", "import", "export", "from", "with", "super", "this", "void", "in", "of", "sizeof", "elif", "except", "lambda",
  "using", "lock", "foreach", "when", "match", "select", "defer", "go", "loop", "unless", "until", "begin", "rescue", "ensure",
]);

const indentOf = (l: string) => { let n = 0; for (const ch of l) { if (ch === " ") n++; else if (ch === "\t") n += 4; else break; } return n; };

/** Strip string literals and line comments so braces inside them are not counted. */
function codeOnly(line: string, hashComments: boolean): string {
  let s = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
  const c = s.indexOf("//");
  if (c >= 0) s = s.slice(0, c);
  if (hashComments) { const h = s.indexOf("#"); if (h >= 0) s = s.slice(0, h); }
  return s;
}

/** Comment/string-stripped lines, computed once per file (nested symbols rescan the same lines). */
const cleanCache = new WeakMap<string[], (string | undefined)[]>();
function cleanLine(lines: string[], j: number, hash: boolean): string {
  let c = cleanCache.get(lines);
  if (!c) cleanCache.set(lines, (c = new Array(lines.length)));
  const v = c[j];
  if (v !== undefined) return v;
  return (c[j] = codeOnly(lines[j], hash).replace(/\/\*.*?\*\//g, ""));
}

/** End of a brace block that starts on (or within a few lines after) `start` (0-based). */
function braceEnd(lines: string[], start: number, hashComments = false): number {
  let depth = 0, paren = 0, opened = false, inBlockComment = false;
  const limit = Math.min(lines.length, start + MAX_BLOCK);
  for (let j = start; j < limit; j++) {
    let s = lines[j];
    if (inBlockComment) { const e = s.indexOf("*/"); if (e < 0) continue; s = s.slice(e + 2); inBlockComment = false; }
    s = s === lines[j] ? cleanLine(lines, j, hashComments) : codeOnly(s, hashComments).replace(/\/\*.*?\*\//g, "");
    const bc = s.indexOf("/*");
    if (bc >= 0) { s = s.slice(0, bc); inBlockComment = true; }
    for (let k = 0; k < s.length; k++) {
      const ch = s.charCodeAt(k);
      if (ch !== 123 && ch !== 125 && ch !== 40 && ch !== 41) continue; // { } ( )
      if (!opened) {
        if (ch === 40) { paren++; continue; }
        if (ch === 41) { paren--; continue; }
        if (paren > 0) continue; // braces in parameter types / defaults are not the body
      }
      if (ch === 123) { depth++; opened = true; }
      else if (ch === 125) depth--;
    }
    if (opened && depth <= 0) return j;
    if (!opened) {
      if (paren > 0 && j < start + 60) continue; // multi-line parameter list
      const t = s.trim();
      if (t.endsWith(";") || (j > start && t === "")) return j > start && t === "" ? j - 1 : j;
      if (j >= start + 3 && !/[,(:=>|&]\s*$/.test(t)) return start; // no block: a one-line declaration
      if (j >= start + 12) return start;
    }
  }
  return opened && limit < lines.length ? limit - 1 : start; // never closed: unknown extent, claim only the header
}

/** End of an indentation block (Python, YAML-like): last non-blank line indented deeper than the header. */
function indentEnd(lines: string[], start: number): number {
  const base = indentOf(lines[start]);
  // Skip a multi-line signature: parentheses opened on the header line.
  let j = start, paren = 0;
  do {
    for (const ch of codeOnly(lines[j], true)) { if (ch === "(" || ch === "[") paren++; else if (ch === ")" || ch === "]") paren--; }
    j++;
  } while (paren > 0 && j < lines.length && j < start + 50);
  let last = j - 1;
  const limit = Math.min(lines.length, start + MAX_BLOCK);
  for (; j < limit; j++) {
    const t = lines[j].trim();
    if (!t || t.startsWith("#")) continue;
    if (indentOf(lines[j]) <= base) break;
    last = j;
  }
  return last;
}

/** Ruby: the matching `end` at the same indentation. */
function rubyEnd(lines: string[], start: number): number {
  const base = indentOf(lines[start]);
  const limit = Math.min(lines.length, start + MAX_BLOCK);
  for (let j = start + 1; j < limit; j++) {
    const t = lines[j].trim();
    if (!t) continue;
    const ind = indentOf(lines[j]);
    if (ind === base && /^end\b/.test(t)) return j;
    if (ind < base) return j - 1;
  }
  return start;
}

const trimBlank = (lines: string[], start: number, end: number) => { while (end > start && !lines[end].trim()) end--; return end; };

/** Markdown: up to the next heading of the same or a higher level. */
function headingEnd(lines: string[], start: number, level: number): number {
  let fence = false;
  for (let j = start + 1; j < lines.length; j++) {
    if (/^\s*(```|~~~)/.test(lines[j])) fence = !fence;
    if (fence) continue;
    const m = /^(#{1,6})\s/.exec(lines[j]);
    if (m && m[1].length <= level) return trimBlank(lines, start, j - 1);
  }
  return trimBlank(lines, start, lines.length - 1);
}

const sig = (l: string) => l.trim().replace(/\s*\{\s*$/, "").slice(0, 160);

/** Signature that may span lines: join until the parameter list closes (or the body opens). */
function sigAt(lines: string[], i: number): string {
  let text = lines[i].trim();
  let paren = 0;
  for (const ch of text) { if (ch === "(") paren++; else if (ch === ")") paren--; }
  for (let j = i + 1; paren > 0 && j < Math.min(lines.length, i + 30) && text.length < 400; j++) {
    const t = lines[j].trim().replace(/\/\/.*$/, "");
    for (const ch of t) { if (ch === "(") paren++; else if (ch === ")") paren--; }
    text += (/[([]$/.test(text) || /^[)\]]/.test(t) ? "" : " ") + t;
  }
  text = text.replace(/,\s*\)/g, ")").replace(/\(\s+/g, "(");
  return sig(text.length > 160 ? text.slice(0, 157) + "…" : text);
}

interface Rule { re: RegExp; kind: SymbolKind | ((m: RegExpExecArray) => SymbolKind); name: (m: RegExpExecArray) => string; inClass?: boolean; topOnly?: boolean; container?: boolean }

const ID = "[A-Za-z_$][\\w$]*";
const JS_RULES: Rule[] = [
  { re: new RegExp(`^(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?class\\s+(${ID})`), kind: "class", name: (m) => m[1], container: true },
  { re: new RegExp(`^(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${ID})\\s*[<(]`), kind: "function", name: (m) => m[1] },
  { re: new RegExp(`^(?:export\\s+)?(?:declare\\s+)?interface\\s+(${ID})`), kind: "interface", name: (m) => m[1] },
  { re: new RegExp(`^(?:export\\s+)?(?:declare\\s+)?type\\s+(${ID})\\s*(?:<[^=]*>)?\\s*=`), kind: "type", name: (m) => m[1] },
  { re: new RegExp(`^(?:export\\s+)?(?:declare\\s+)?(?:const\\s+)?enum\\s+(${ID})`), kind: "enum", name: (m) => m[1] },
  { re: new RegExp(`^(?:export\\s+)?(?:declare\\s+)?(?:namespace|module)\\s+(${ID})`), kind: "module", name: (m) => m[1], container: true },
  { re: new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)?\\s*(?::[^=]+)?=>|\\(\\s*$|${ID}\\s*=>|(?:React\\.)?(?:memo|forwardRef|useCallback)\\s*\\()`), kind: "function", name: (m) => m[1] },
  { re: new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*(?::[^=]+)?=\\s*(?!require\\(|await\\s+import\\(|import\\()`), kind: "variable", name: (m) => m[1], topOnly: true },
  // Class members: methods and arrow-function properties (only inside a class).
  { re: new RegExp(`^(?:(?:public|private|protected|static|readonly|abstract|override|async|declare|get|set)\\s+)*\\*?\\s*(#?${ID})\\s*(?:<[^>]*>)?\\s*\\([^;]*$`), kind: "method", name: (m) => m[1], inClass: true },
  { re: new RegExp(`^(?:(?:public|private|protected|static|readonly)\\s+)*(#?${ID})\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:\\([^)]*\\)|${ID})\\s*(?::[^=]+)?=>`), kind: "method", name: (m) => m[1], inClass: true },
];
const ROUTE_RE = /\b(?:app|router|server|api|routes?|r)\.(get|post|put|patch|delete|all|use|options|head)\(\s*(['"`])([^'"`]{1,200})\2/;

const PY_RULES: Rule[] = [
  { re: /^class\s+([A-Za-z_]\w*)/, kind: "class", name: (m) => m[1], container: true },
  { re: /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: (m) => "function", name: (m) => m[1] },
];
const GO_RULES: Rule[] = [
  { re: /^func\s+\(\s*\w*\s*\*?\s*([A-Za-z_]\w*)[^)]*\)\s*([A-Za-z_]\w*)\s*[([]/, kind: "method", name: (m) => m[2] },
  { re: /^func\s+([A-Za-z_]\w*)\s*[([]/, kind: "function", name: (m) => m[1] },
  { re: /^type\s+([A-Za-z_]\w*)\s+struct\b/, kind: "struct", name: (m) => m[1] },
  { re: /^type\s+([A-Za-z_]\w*)\s+interface\b/, kind: "interface", name: (m) => m[1] },
  { re: /^type\s+([A-Za-z_]\w*)\s+/, kind: "type", name: (m) => m[1] },
];
const RUST_RULES: Rule[] = [
  { re: /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function", name: (m) => m[1] },
  { re: /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/, kind: "struct", name: (m) => m[1] },
  { re: /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, kind: "enum", name: (m) => m[1] },
  { re: /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/, kind: "trait", name: (m) => m[1], container: true },
  { re: /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/, kind: "module", name: (m) => m[1], container: true },
  { re: /^(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/, kind: "type", name: (m) => m[1] },
  { re: /^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+?\s+for\s+)?([A-Za-z_][\w]*)/, kind: "impl", name: (m) => m[1], container: true },
];
const JVM_MODS = "(?:public|private|protected|internal|static|final|abstract|override|virtual|async|suspend|open|synchronized|inline|operator|sealed|partial|readonly|extern|unsafe|new|data|inner|private\\s*\\(set\\)|@\\w+(?:\\([^)]*\\))?)";
const JVM_RULES: Rule[] = [
  { re: new RegExp(`^(?:${JVM_MODS}\\s+)*(class|interface|enum|struct|record|object|trait|protocol|extension)\\s+([A-Za-z_]\\w*)`), kind: (m) => (m[1] === "interface" || m[1] === "protocol" ? "interface" : m[1] === "enum" ? "enum" : m[1] === "struct" ? "struct" : m[1] === "trait" ? "trait" : "class"), name: (m) => m[2], container: true },
  // Kotlin/Swift/Scala/Dart functions with a keyword (top level or in a class).
  { re: new RegExp(`^(?:${JVM_MODS}\\s+)*(?:fun|func|def)\\s+(?:<[^>]+>\\s*)?(?:[\\w.]+\\.)?([A-Za-z_]\\w*)\\s*[(<]`), kind: "function", name: (m) => m[1] },
  // Java/C# methods: modifiers + return type + name( … not ending in ';'.
  { re: new RegExp(`^(?:${JVM_MODS}\\s+)+(?:<[^>]+>\\s*)?[\\w<>\\[\\],.?]+\\s+([A-Za-z_]\\w*)\\s*\\([^;]*$`), kind: "method", name: (m) => m[1], inClass: true },
  { re: /^([A-Z]\w*)\s*\([^;]*\)\s*(?::[^{]*)?\{?\s*$/, kind: "method", name: (m) => m[1], inClass: true }, // constructors
];
const C_RULES: Rule[] = [
  { re: /^(?:typedef\s+)?(struct|class|enum|union)\s+([A-Za-z_]\w*)\s*(?::[^{;]*)?\{?\s*$/, kind: (m) => (m[1] === "enum" ? "enum" : m[1] === "class" ? "class" : "struct"), name: (m) => m[2], container: true },
  { re: /^namespace\s+([A-Za-z_]\w*)/, kind: "module", name: (m) => m[1], container: true },
  { re: /^(?:template\s*<[^>]*>\s*)?(?:(?:static|inline|extern|virtual|constexpr|const|unsigned|signed|struct|explicit|friend)\s+)*[A-Za-z_][\w:<>,]*[\s*&]+([A-Za-z_][\w:~]*)\s*\([^;]*$/, kind: "function", name: (m) => m[1] },
];
const RUBY_RULES: Rule[] = [
  { re: /^class\s+([A-Z][\w:]*)/, kind: "class", name: (m) => m[1], container: true },
  { re: /^module\s+([A-Z][\w:]*)/, kind: "module", name: (m) => m[1], container: true },
  { re: /^def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/, kind: "function", name: (m) => m[1] },
];
const PHP_RULES: Rule[] = [
  { re: /^(?:(?:abstract|final|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] === "interface" ? "interface" : m[1] === "trait" ? "trait" : m[1] === "enum" ? "enum" : "class"), name: (m) => m[2], container: true },
  { re: /^(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/, kind: "function", name: (m) => m[1] },
];

const RULES: Record<Exclude<Family, "md">, Rule[]> = { js: JS_RULES, py: PY_RULES, go: GO_RULES, rust: RUST_RULES, jvm: JVM_RULES, c: C_RULES, ruby: RUBY_RULES, php: PHP_RULES };

/** Extract symbols from one file. `rel` decides the language family; unknown families return []. */
export function extractSymbols(rel: string, text: string): CodeSymbol[] {
  const family = familyOf(rel);
  if (!family) return [];
  const lines = text.split(/\r?\n/);
  return family === "md" ? markdownSymbols(lines) : codeSymbols(family, lines);
}

function markdownSymbols(lines: string[]): CodeSymbol[] {
  const out: CodeSymbol[] = [];
  let fence = false;
  for (let i = 0; i < lines.length && out.length < MAX_SYMBOLS; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    if (fence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (m) out.push({ name: m[2].slice(0, 120), kind: "section", line: i + 1, endLine: headingEnd(lines, i, m[1].length) + 1, signature: lines[i].trim().slice(0, 160) });
  }
  return out;
}

function codeSymbols(family: Exclude<Family, "md">, lines: string[]): CodeSymbol[] {
  const rules = RULES[family];
  const out: CodeSymbol[] = [];
  const stack: CodeSymbol[] = []; // open containers (classes, impls, modules)
  // The function/method whose body we are in: its lines are not declarations (nested helpers,
  // locals and calls stay out of the outline), but anything indented at or above its header is
  // checked again, so a miscounted brace can never hide the rest of the file.
  let body: { end: number; indent: number } | null = null;
  const hash = family === "py" || family === "ruby";
  let inBlockComment = false;
  let pyDocQuote: string | null = null;
  const endOf = (i: number) => (family === "py" ? indentEnd(lines, i) : family === "ruby" ? rubyEnd(lines, i) : braceEnd(lines, i, false));

  for (let i = 0; i < lines.length && out.length < MAX_SYMBOLS; i++) {
    const raw = lines[i];
    if (raw.length > 2000) continue; // minified / generated
    let t = raw.trim();
    if (!t) continue;
    // Skip comments and Python docstrings.
    if (inBlockComment) { if (t.includes("*/")) inBlockComment = false; continue; }
    if (pyDocQuote) { if (t.includes(pyDocQuote)) pyDocQuote = null; continue; }
    if (family === "py") {
      const q = /^[rubf]*("""|''')/i.exec(t);
      if (q) { if (!t.slice(q[0].length).includes(q[1])) pyDocQuote = q[1]; continue; }
    }
    if (t.startsWith("/*")) { if (!t.includes("*/")) inBlockComment = true; continue; }
    if (t.startsWith("//") || t.startsWith("*") || (hash && t.startsWith("#") && !t.startsWith("#["))) continue;

    while (stack.length && stack[stack.length - 1].endLine < i + 1) stack.pop();
    const container = stack[stack.length - 1];
    const indent = indentOf(raw);

    // Decorator routes: @app.get("/x") / @router.post('/y') / @app.route("/z") above a def.
    if (family === "py" && t.startsWith("@")) {
      const m = /^@(?:\w+\.)*(route|get|post|put|patch|delete|websocket)\(\s*['"]([^'"]+)['"]/.exec(t);
      if (m) {
        let d = i + 1; while (d < lines.length && lines[d].trim().startsWith("@")) d++;
        const end = d < lines.length ? indentEnd(lines, d) : i;
        out.push({ name: `${m[1] === "route" ? "ROUTE" : m[1].toUpperCase()} ${m[2]}`, kind: "route", line: i + 1, endLine: end + 1, signature: t.slice(0, 160) });
      }
      continue;
    }
    if (family === "js") {
      const r = (t.includes("('") || t.includes('("') || t.includes("(`")) ? ROUTE_RE.exec(t) : null;
      if (r && !/^(?:import|export\s+\{)/.test(t)) {
        out.push({ name: `${r[1].toUpperCase()} ${r[3]}`, kind: "route", line: i + 1, endLine: braceEnd(lines, i) + 1, signature: sig(t) });
        continue;
      }
    }

    if (body && i + 1 <= body.end && indent > body.indent) continue;

    for (const rule of rules) {
      if (rule.inClass && !(container && ["class", "interface", "trait", "impl", "struct"].includes(container.kind))) continue;
      if (rule.topOnly && (indent > 0 || container)) continue;
      const m = rule.re.exec(t);
      if (!m) continue;
      const name = rule.name(m);
      if (!name || KEYWORDS.has(name)) continue;
      // Java/C#/C methods need a body opening nearby (not a call or prototype).
      if ((family === "jvm" || family === "c") && (rule.kind === "method" || rule.kind === "function")) {
        const look = lines.slice(i, i + 3).join(" ");
        if (!/\)\s*(?:const\s*)?(?:noexcept\s*)?(?:throws [\w., ]+)?\s*(?:->\s*[^{]+)?(?::[^{]*)?\{|=>|\)\s*=\s*[^=]/.test(look) && !/\b(fun|func|def)\b/.test(t)) continue;
        if (family === "c" && indent > 0 && !container) continue;
      }
      let kind = typeof rule.kind === "function" ? rule.kind(m) : rule.kind;
      if ((family === "py" || family === "ruby" || family === "jvm" || family === "php" || family === "rust") && kind === "function" && container && ["class", "impl", "trait", "struct", "interface", "module"].includes(container.kind)) kind = "method";
      if (family === "py" && kind === "function" && indent > 0 && !container) break; // nested helper inside a function
      const end = endOf(i);
      const sym: CodeSymbol = { name, kind, line: i + 1, endLine: Math.max(i, end) + 1, signature: sigAt(lines, i) };
      if (kind === "method" || (container && family !== "js")) sym.container = container?.name;
      if (family === "go" && kind === "method") sym.container = /^func\s+\(\s*\w*\s*\*?\s*([A-Za-z_]\w*)/.exec(t)?.[1];
      out.push(sym);
      if (!rule.container && sym.endLine > sym.line && (sym.kind === "function" || sym.kind === "method" || sym.kind === "variable")) body = { end: sym.endLine, indent };
      if (rule.container) stack.push(sym);
      break;
    }
  }
  return out;
}
