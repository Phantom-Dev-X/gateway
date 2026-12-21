/**
 * Stage 2 review sheet — one static HTML file. No JavaScript, no iframes: each width is a plain
 * element with `container-type: inline-size`, so the layout really responds to its own width.
 * Nothing here touches the real extension.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CSS, MARKUP } from "./native-proposal.mjs";

const DARK = `--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#181818;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-icon-foreground:#cccccc;--vscode-panel-border:#2b2b2b;--vscode-widget-border:#313131;--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-input-border:#3c3c3c;--vscode-input-placeholderForeground:#989898;--vscode-focusBorder:#0078d4;--vscode-button-background:#0078d4;--vscode-button-foreground:#ffffff;--vscode-button-hoverBackground:#026ec1;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#cccccc;--vscode-button-secondaryHoverBackground:#3c3c3c;--vscode-list-inactiveSelectionBackground:#37373d;--vscode-list-hoverBackground:#2a2d2e;--vscode-toolbar-hoverBackground:rgba(90,93,94,.31);--vscode-textCodeBlock-background:rgba(255,255,255,.06);--vscode-textLink-foreground:#4daafc;--vscode-editorWidget-background:#202020;--vscode-testing-iconPassed:#73c991;--vscode-charts-yellow:#cca700;--vscode-errorForeground:#f85149;--vscode-inputValidation-errorBackground:#5a1d1d;--vscode-scrollbarSlider-background:rgba(121,121,121,.4);--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,.7);--vscode-font-size:13px;`;
const LIGHT = `--vscode-editor-background:#ffffff;--vscode-sideBar-background:#f8f8f8;--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#6b6b6b;--vscode-icon-foreground:#424242;--vscode-panel-border:#e5e5e5;--vscode-widget-border:#cecece;--vscode-input-background:#ffffff;--vscode-input-foreground:#3b3b3b;--vscode-input-border:#cecece;--vscode-input-placeholderForeground:#767676;--vscode-focusBorder:#005fb8;--vscode-button-background:#005fb8;--vscode-button-foreground:#ffffff;--vscode-button-hoverBackground:#0258a8;--vscode-button-secondaryBackground:#e5e5e5;--vscode-button-secondaryForeground:#3b3b3b;--vscode-button-secondaryHoverBackground:#d6d6d6;--vscode-list-inactiveSelectionBackground:#e4e6f1;--vscode-list-hoverBackground:#f0f0f0;--vscode-toolbar-hoverBackground:rgba(184,184,184,.31);--vscode-textCodeBlock-background:rgba(0,0,0,.045);--vscode-textLink-foreground:#005fb8;--vscode-editorWidget-background:#ffffff;--vscode-testing-iconPassed:#388a34;--vscode-charts-yellow:#bf8803;--vscode-errorForeground:#e51400;--vscode-inputValidation-errorBackground:#f2dede;--vscode-scrollbarSlider-background:rgba(100,100,100,.4);--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,.7);--vscode-font-size:13px;`;

const pane = (cls, w, theme, label) => `
  <figure class="pane">
    <figcaption>${label} · ${w}px</figcaption>
    <div class="frame" style="width:${w}px">
      <div class="kairo ${theme === "light" ? "light" : ""}" style="${theme === "light" ? LIGHT : DARK}">${MARKUP}</div>
    </div>
  </figure>`;

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Kairo · VS Code-native preview</title>
<style>
  .pane { margin: 0; }
  figcaption { font: 600 10.5px/1 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
               letter-spacing: .08em; text-transform: uppercase; color: #6f7b8d; margin: 0 0 6px 2px; }
  .frame { container-type: inline-size; border-radius: 6px; overflow: hidden;
           box-shadow: 0 0 0 1px rgba(255,255,255,.07); }
  /* stills show the whole panel: nothing clipped mid-card, composer at the end */
  .frame .kairo { height: auto; }
  .frame .scroll { overflow: visible; }
  body { margin: 0; padding: 18px; background: #0d0f13;
         display: flex; flex-wrap: wrap; gap: 20px; align-items: flex-start; }
${CSS}
</style></head>
<body>
  ${pane("d", 340, "dark", "Dark · sidebar")}
  ${pane("d", 620, "dark", "Dark · panel")}
  ${pane("d", 1000, "dark", "Dark · editor tab")}
  ${pane("l", 340, "light", "Light · sidebar")}
  ${pane("l", 620, "light", "Light · panel")}
</body></html>`;

const out = path.resolve(import.meta.dirname, "stage-2-vscode-native.html");
fs.writeFileSync(out, page, "utf8");
console.log(`wrote ${path.basename(out)} (${(page.length / 1024).toFixed(1)} KB)`);
