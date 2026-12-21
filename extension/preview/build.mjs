/**
 * Builds a review sheet: the REAL media/main.css + a mock chat, rendered at three panel widths
 * (narrow sidebar, medium panel, wide editor tab) inside iframes, so every stage can be judged in
 * the shape it will be used in. No network: CSS and markup are inlined.
 *
 *   node preview/build.mjs stage-1-before "Stage 1 — the look today"
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { shell } from "./mock.mjs";

const root = path.resolve(import.meta.dirname, "..");
const css = fs.readFileSync(path.join(root, "media", "main.css"), "utf8");
const stage = process.argv[2] || "stage-1-before";
const title = process.argv[3] || "Preview";
const notes = process.argv[4] || "";

const inner = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>${css}</style></head>
<body class="kairo" data-text-size="md" data-notes-size="md">${shell()}</body></html>`;

const frame = (label, w) => `
  <figure class="pane">
    <figcaption><b>${label}</b><span>${w}px</span></figcaption>
    <div class="device" style="width:${w}px"><iframe title="${label}" srcdoc="${inner.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></iframe></div>
  </figure>`;

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<title>${title}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 22px 24px 40px; background: #14161b; color: #e8ecf6;
         font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  h1 { font-size: 15px; margin: 0 0 2px; letter-spacing: .01em; }
  .sub { color: #97a3b8; font-size: 12px; margin-bottom: 16px; }
  .notes { color: #b9c3d6; font-size: 12.5px; max-width: 980px; margin: 0 0 18px; white-space: pre-line; }
  .row { display: flex; gap: 18px; align-items: flex-start; overflow-x: auto; padding-bottom: 12px; }
  .pane { margin: 0; flex: none; }
  figcaption { display: flex; gap: 8px; align-items: baseline; font-size: 11.5px; color: #97a3b8;
               margin-bottom: 6px; padding-left: 2px; }
  figcaption b { color: #dfe6f5; font-weight: 600; }
  .device { height: 760px; border: 1px solid #2b3140; border-radius: 10px; overflow: hidden; background: #0b0e14; }
  .device iframe { width: 100%; height: 100%; border: 0; display: block; }
</style></head>
<body>
  <h1>${title}</h1>
  <div class="sub">Rendered with the real media/main.css · no network, so Inter falls back to your system UI font</div>
  ${notes ? `<p class="notes">${notes}</p>` : ""}
  <div class="row">
    ${frame("Sidebar", 340)}
    ${frame("Panel", 620)}
    ${frame("Editor tab", 1000)}
  </div>
</body></html>`;

const out = path.join(root, "preview", `${stage}.html`);
fs.writeFileSync(out, page, "utf8");
console.log(`wrote ${path.relative(root, out)} (${(page.length / 1024).toFixed(1)} KB)`);
