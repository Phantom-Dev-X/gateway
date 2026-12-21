/**
 * Stage 2 review sheet: the VS Code-native proposal, emulating Dark Modern and Light Modern by
 * defining the same --vscode-* variables VS Code injects. Nothing here touches the real extension.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CSS, MARKUP } from "./native-proposal.mjs";

const DARK = `--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#181818;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-icon-foreground:#cccccc;--vscode-panel-border:#2b2b2b;--vscode-widget-border:#313131;--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-input-border:#3c3c3c;--vscode-input-placeholderForeground:#989898;--vscode-focusBorder:#0078d4;--vscode-button-background:#0078d4;--vscode-button-foreground:#ffffff;--vscode-button-hoverBackground:#026ec1;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#cccccc;--vscode-button-secondaryHoverBackground:#3c3c3c;--vscode-list-inactiveSelectionBackground:#37373d;--vscode-list-hoverBackground:#2a2d2e;--vscode-toolbar-hoverBackground:rgba(90,93,94,.31);--vscode-textCodeBlock-background:rgba(255,255,255,.06);--vscode-textLink-foreground:#4daafc;--vscode-editorWidget-background:#202020;--vscode-testing-iconPassed:#73c991;--vscode-charts-yellow:#cca700;--vscode-errorForeground:#f85149;--vscode-inputValidation-errorBackground:#5a1d1d;--vscode-scrollbarSlider-background:rgba(121,121,121,.4);--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,.7);--vscode-font-size:13px;`;
const LIGHT = `--vscode-editor-background:#ffffff;--vscode-sideBar-background:#f8f8f8;--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#6b6b6b;--vscode-icon-foreground:#424242;--vscode-panel-border:#e5e5e5;--vscode-widget-border:#cecece;--vscode-input-background:#ffffff;--vscode-input-foreground:#3b3b3b;--vscode-input-border:#cecece;--vscode-input-placeholderForeground:#767676;--vscode-focusBorder:#005fb8;--vscode-button-background:#005fb8;--vscode-button-foreground:#ffffff;--vscode-button-hoverBackground:#0258a8;--vscode-button-secondaryBackground:#e5e5e5;--vscode-button-secondaryForeground:#3b3b3b;--vscode-button-secondaryHoverBackground:#d6d6d6;--vscode-list-inactiveSelectionBackground:#e4e6f1;--vscode-list-hoverBackground:#f0f0f0;--vscode-toolbar-hoverBackground:rgba(184,184,184,.31);--vscode-textCodeBlock-background:rgba(0,0,0,.045);--vscode-textLink-foreground:#005fb8;--vscode-editorWidget-background:#ffffff;--vscode-testing-iconPassed:#388a34;--vscode-charts-yellow:#bf8803;--vscode-errorForeground:#e51400;--vscode-inputValidation-errorBackground:#f2dede;--vscode-scrollbarSlider-background:rgba(100,100,100,.4);--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,.7);--vscode-font-size:13px;`;

const doc = (vars) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><style>
:root{${vars}}
${CSS}
</style></head><body>${MARKUP}</body></html>`;

const THEMES = { dark: doc(DARK), light: doc(LIGHT) };

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<title>Stage 2 · VS Code-native proposal</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px 22px 36px; background: #14161b; color: #e8ecf6;
         font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  h1 { font-size: 15px; margin: 0 0 2px; }
  .sub { color: #97a3b8; font-size: 12px; }
  .bar { display: flex; gap: 6px; align-items: center; margin: 14px 0 16px; flex-wrap: wrap; }
  .bar button { background: #21262f; color: #cdd6e6; border: 1px solid #2f3744; border-radius: 6px;
                padding: 5px 11px; font: inherit; font-size: 12px; cursor: pointer; }
  .bar button[aria-pressed="true"] { background: #2d3b55; border-color: #4a6da8; color: #fff; }
  .bar .gap { width: 10px; }
  .row { display: flex; gap: 18px; align-items: flex-start; overflow-x: auto; padding-bottom: 10px; }
  figure { margin: 0; flex: none; }
  figcaption { font-size: 11.5px; color: #97a3b8; margin-bottom: 6px; padding-left: 2px; }
  figcaption b { color: #dfe6f5; font-weight: 600; }
  .device { height: 720px; border: 1px solid #2b3140; border-radius: 8px; overflow: hidden; }
  .device iframe { width: 100%; height: 100%; border: 0; display: block; }
  .notes { max-width: 1000px; margin: 22px 0 0; padding: 14px 16px; border: 1px solid #262c37;
           border-radius: 8px; background: #171a21; color: #b9c3d6; font-size: 12.5px; }
  .notes h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .09em; color: #8c9ab0; margin: 0 0 8px; }
  .notes ul { margin: 0; padding-left: 18px; }
  .notes li { margin: 4px 0; }
  .notes b { color: #e8ecf6; font-weight: 600; }
</style></head>
<body>
  <h1>Stage 2 · VS Code-native proposal</h1>
  <div class="sub">Preview only — the real extension is untouched. Theme emulated with the same <code>--vscode-*</code> variables the host injects.</div>

  <div class="bar">
    <button data-theme="dark" aria-pressed="true">Dark Modern</button>
    <button data-theme="light" aria-pressed="false">Light Modern</button>
    <span class="gap"></span>
    <button data-w="340" aria-pressed="false">340px sidebar</button>
    <button data-w="620" aria-pressed="true">620px panel</button>
    <button data-w="1000" aria-pressed="false">1000px editor tab</button>
  </div>

  <div class="row" id="row"></div>

  <div class="notes">
    <h2>What changed and why</h2>
    <ul>
      <li><b>Fills the panel.</b> No 490×850 window, no shadow, no haze: the panel is the window. It is usable at 340px and doesn't float in dead space at 1000px.</li>
      <li><b>Your theme, not ours.</b> Every colour comes from <code>--vscode-*</code>, so Light, Dark, High Contrast and any custom theme work — the same file renders both ways above.</li>
      <li><b>No fake chrome.</b> The invented titlebar is now a 32px view toolbar (like Explorer/Source Control), and the breadcrumb shows the real folder and file — the hardcoded "workspace / workspace" is gone.</li>
      <li><b>Familiar chat layout.</b> You on the right, Kairo plain on the left, one quiet "Working · 3 of 5 steps" line you can open, copy/regenerate on hover, composer always pinned at the bottom with send on the right — the same places as the chat apps you already use.</li>
      <li><b>Cards, not billboards.</b> Approval and terminal cards are bordered widgets with a small badge, actions bottom-right (Allow = primary), and the "always allow this file" checkbox inline instead of a separate dialog.</li>
      <li><b>Readable density.</b> 13px body (VS Code's own size), 11.5px secondary, monospace for code and commands — bigger than today's 12px, tighter than a phone mock.</li>
      <li><b>Navigation stays put.</b> New session / Chats / Settings in the same corner always; "Files &amp; diffs" in the context strip; a "Jump to latest" pill only when you've scrolled up.</li>
    </ul>
  </div>

  <script>
    const THEMES = ${JSON.stringify(THEMES)};
    const WIDTHS = [{ w: 340, label: "Sidebar" }, { w: 620, label: "Panel" }, { w: 1000, label: "Editor tab" }];
    let theme = "dark", active = 620;
    const row = document.getElementById("row");
    function render() {
      row.innerHTML = "";
      WIDTHS.filter((x) => active === x.w).forEach((x) => {
        const fig = document.createElement("figure");
        fig.innerHTML = '<figcaption><b>' + x.label + ' · ' + x.w + 'px</b></figcaption>' +
          '<div class="device" style="width:' + x.w + 'px"></div>';
        const frame = document.createElement("iframe");
        frame.setAttribute("title", x.label);
        frame.srcdoc = THEMES[theme];
        fig.querySelector(".device").appendChild(frame);
        row.appendChild(fig);
      });
    }
    document.querySelectorAll("[data-theme]").forEach((b) => b.addEventListener("click", () => {
      theme = b.dataset.theme;
      document.querySelectorAll("[data-theme]").forEach((o) => o.setAttribute("aria-pressed", String(o === b)));
      render();
    }));
    document.querySelectorAll("[data-w]").forEach((b) => b.addEventListener("click", () => {
      active = Number(b.dataset.w);
      document.querySelectorAll("[data-w]").forEach((o) => o.setAttribute("aria-pressed", String(o === b)));
      render();
    }));
    render();
  </script>
</body></html>`;

const out = path.resolve(import.meta.dirname, "stage-2-vscode-native.html");
fs.writeFileSync(out, page, "utf8");
console.log(`wrote ${path.basename(out)} (${(page.length / 1024).toFixed(1)} KB)`);
