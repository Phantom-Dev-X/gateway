/**
 * A live preview: the real shell (from webviewHtml.ts), the real stylesheet, and the real compiled
 * webview script, driven by the same messages the extension host would send. Nothing is mocked,
 * so a screenshot here is what the panel draws.
 *
 *   node preview/build-live.mjs && node preview/shoot.mjs
 */
import * as fs from "node:fs";
import * as path from "node:path";
const root = path.resolve(import.meta.dirname, "..");

const main = fs.readFileSync(path.join(root, "media", "main.css"), "utf8");
const skin = fs.readFileSync(path.join(root, "media", "skin.css"), "utf8");
const script = fs.readFileSync(path.join(root, "media", "main.js"), "utf8");
const shell = fs.readFileSync(path.join(root, "src", "host", "webviewHtml.ts"), "utf8");

const SPARK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/></svg>`;
const BACK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m15 18-6-6 6-6"/></svg>`;

// The body of the real template, with the host's template values filled in.
const body = shell
  .slice(shell.indexOf('<body class="kairo"'), shell.indexOf("</body>") + "</body>".length)
  .replace(/\$\{SPARK\}/g, SPARK)
  .replace(/\$\{back\}/g, BACK)
  .replace(/\$\{clampTextSize\(textSizes\.text\)\}/g, "100")
  .replace(/\$\{clampTextSize\(textSizes\.notes\)\}/g, "100");

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<style>${main}\n${skin}</style>
</head>
${body}
<script>
  // The smallest honest stand-in for the VS Code webview API: we keep what the page posts.
  window.__posted = [];
  window.acquireVsCodeApi = () => ({
    postMessage: (m) => window.__posted.push(m),
    getState: () => undefined,
    setState: () => {},
  });
</script>
<script>${script}</script>
<script>
  const push = (m) => window.postMessage(m, "*");
  window.__push = push;
  window.__ready = false;
</script>
</html>`;

fs.writeFileSync(path.join(root, "preview", "live.html"), page);
console.log("wrote preview/live.html", (page.length / 1024).toFixed(0) + "KB");
