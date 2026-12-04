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

/** Workspace file references such as src/app.ts or src/app.ts:42 become clickable. */
const FILE_REF = /(^|[\s(>"'`])((?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|scss|html|py|rs|go|java|kt|cs|cpp|c|h|hpp|rb|php|sh|yml|yaml|toml|vue|svelte|sql|txt))(?::(\d+))?(?=$|[\s),.;:<"'`])/g;

function linkFileRefs(html: string): string {
  // Only touch text outside tags and outside <pre> blocks.
  return html
    .split(/(<pre[\s\S]*?<\/pre>|<[^>]+>)/g)
    .map((part) => (part.startsWith("<") ? part : part.replace(FILE_REF, (_m, pre, file, line) =>
      `${pre}<span class="fileref" data-file="${esc(file)}"${line ? ` data-line="${line}"` : ""}>${esc(file)}${line ? `:${line}` : ""}</span>`)))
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
