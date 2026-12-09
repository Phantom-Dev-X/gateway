import { marked } from "marked";
import { esc } from "./dom";

marked.setOptions({ gfm: true, breaks: true });
// Raw HTML from the model is shown as text, and remote images are not loaded.
marked.use({
  renderer: {
    html(token: { text: string }) { return esc(token.text); },
    image(token: { href: string; text: string }) { return `<a href="${esc(token.href)}">${esc(token.text || token.href)}</a>`; },
  },
});

/**
 * Workspace file references become tappable text that opens the file in the editor:
 * src/app.ts, src/app.ts:42, src/app.ts:12-35 (selects the range), .gitignore, Dockerfile.
 * Works on HTML-escaped text, so it is safe to run over esc() output.
 */
const EXTS = "ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|css|scss|less|html|py|rs|go|java|kt|cs|cpp|c|h|hpp|rb|php|sh|ps1|bat|yml|yaml|toml|ini|cfg|conf|env|xml|svg|vue|svelte|sql|txt|log|csv|lock|gradle|swift|dart|lua";
const NAMED = String.raw`\.gitignore|\.gitattributes|\.env(?:\.[\w-]+)?|\.npmrc|\.nvmrc|\.editorconfig|\.prettierrc|\.eslintrc|\.dockerignore|\.vscodeignore|Dockerfile|Makefile|LICENSE`;
const FILE_REF = new RegExp(
  String.raw`(^|[\s(>"'` + "`" + String.raw`\[;])((?:[\w.@-]+\/)*(?:${NAMED}|[\w.@-]*[\w@-]\.(?:${EXTS})))(?::(\d+)(?:-(\d+))?)?(?=$|[\s),.;:<"'` + "`" + String.raw`\]&])`,
  "g",
);
/** Library names that look like files ("Node.js") are left alone. */
const NOT_FILES = /^(?:node|next|vue|nuxt|express|three|chart|d3|react|angular|nest|ember|backbone|socket\.io)\.js$/i;

export function linkify(escaped: string): string {
  return escaped.replace(FILE_REF, (m, pre: string, file: string, line?: string, end?: string) => {
    if (NOT_FILES.test(file)) return m;
    const attrs = `data-file="${file}"${line ? ` data-line="${line}"` : ""}${end ? ` data-end="${end}"` : ""}`;
    return `${pre}<span class="fileref" ${attrs} title="Open in editor">${file}${line ? `:${line}${end ? `-${end}` : ""}` : ""}</span>`;
  });
}

/** Escape plain text and make its file references tappable. */
export function linkText(text: string): string {
  return linkify(esc(String(text ?? "")));
}

function linkFileRefs(html: string): string {
  // Only touch text outside tags, outside <pre> blocks and outside existing links.
  return html
    .split(/(<pre[\s\S]*?<\/pre>|<a\b[\s\S]*?<\/a>|<[^>]+>)/g)
    .map((part) => (part.startsWith("<") ? part : linkify(part)))
    .join("");
}

function enhanceCode(html: string): string {
  return html.replace(/<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g, (_m, lang: string | undefined, body: string) =>
    `<div class="code-block"><div class="code-head"><span>${esc(lang || "code")}</span><button type="button" data-copy>Copy</button></div><pre><code>${body}</code></pre></div>`);
}

/** Model output → HTML. Raw HTML in the source is escaped, not rendered. */
export function renderMarkdown(src: string): string {
  try {
    const html = marked.parse(String(src ?? ""), { async: false }) as string;
    return linkFileRefs(enhanceCode(html));
  } catch {
    return `<p>${esc(src)}</p>`;
  }
}

/**
 * One line of Kairo's working notes (or a short label) → HTML: **bold**, *italic*, `code` and links
 * like in answers, headings ("## Title") as bold text, list markers removed (each line is already a
 * bullet), file references tappable. Raw HTML stays text.
 */
export function renderInline(src: string): string {
  let text = String(src ?? "");
  const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(text);
  if (heading) text = heading[1].replace(/\s+#+\s*$/, "");
  text = text.replace(/^\s*[-*+]\s+(?=\S)/, "");
  try {
    const html = marked.parseInline(text, { async: false }) as string;
    const out = linkFileRefs(html);
    return heading ? `<strong>${out}</strong>` : out;
  } catch {
    return linkText(text);
  }
}
