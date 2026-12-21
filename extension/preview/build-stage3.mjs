/**
 * Stage 3 review sheet. One static file, no JavaScript: the tabs are radio inputs + :checked, so
 * you can flip between the states instead of me regenerating a page each time.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CSS, render } from "./native-proposal.mjs";

const DARK = `--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#181818;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-icon-foreground:#cccccc;--vscode-panel-border:#2b2b2b;--vscode-widget-border:#313131;--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-input-border:#3c3c3c;--vscode-input-placeholderForeground:#989898;--vscode-focusBorder:#0078d4;--vscode-button-background:#0078d4;--vscode-button-foreground:#ffffff;--vscode-button-hoverBackground:#026ec1;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#cccccc;--vscode-button-secondaryHoverBackground:#3c3c3c;--vscode-list-inactiveSelectionBackground:#37373d;--vscode-list-hoverBackground:#2a2d2e;--vscode-toolbar-hoverBackground:rgba(90,93,94,.31);--vscode-textCodeBlock-background:rgba(255,255,255,.06);--vscode-textLink-foreground:#4daafc;--vscode-editorWidget-background:#202020;--vscode-testing-iconPassed:#73c991;--vscode-charts-yellow:#cca700;--vscode-errorForeground:#f85149;--vscode-inputValidation-errorBackground:#5a1d1d;--vscode-gitDecoration-addedResourceForeground:#81b88b;--vscode-gitDecoration-deletedResourceForeground:#e5807e;--vscode-scrollbarSlider-background:rgba(121,121,121,.4);--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,.7);--vscode-font-size:13px;`;
const LIGHT = `--vscode-editor-background:#ffffff;--vscode-sideBar-background:#f8f8f8;--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#6b6b6b;--vscode-icon-foreground:#424242;--vscode-panel-border:#e5e5e5;--vscode-widget-border:#cecece;--vscode-input-background:#ffffff;--vscode-input-foreground:#3b3b3b;--vscode-input-border:#cecece;--vscode-input-placeholderForeground:#767676;--vscode-focusBorder:#005fb8;--vscode-button-background:#005fb8;--vscode-button-foreground:#ffffff;--vscode-button-hoverBackground:#0258a8;--vscode-button-secondaryBackground:#e5e5e5;--vscode-button-secondaryForeground:#3b3b3b;--vscode-button-secondaryHoverBackground:#d6d6d6;--vscode-list-inactiveSelectionBackground:#e4e6f1;--vscode-list-hoverBackground:#f0f0f0;--vscode-toolbar-hoverBackground:rgba(184,184,184,.31);--vscode-textCodeBlock-background:rgba(0,0,0,.045);--vscode-textLink-foreground:#005fb8;--vscode-editorWidget-background:#ffffff;--vscode-testing-iconPassed:#388a34;--vscode-charts-yellow:#bf8803;--vscode-errorForeground:#e51400;--vscode-inputValidation-errorBackground:#f2dede;--vscode-gitDecoration-addedResourceForeground:#48985d;--vscode-gitDecoration-deletedResourceForeground:#c74e39;--vscode-scrollbarSlider-background:rgba(100,100,100,.4);--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,.7);--vscode-font-size:13px;`;

const pane = (state, w, theme) => `
    <figure class="pane">
      <figcaption>${theme === "light" ? "Light" : "Dark"} · ${w}px</figcaption>
      <div class="frame" style="width:${w}px">
        <div class="kairo ${theme === "light" ? "light" : ""}" style="${theme === "light" ? LIGHT : DARK}">${render(state)}</div>
      </div>
    </figure>`;

const section = (id, state) => `
  <section class="state s-${id}">
    ${pane(state, 340, "dark")}
    ${pane(state, 620, "dark")}
    ${pane(state, 620, "light")}
  </section>`;

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Kairo · preview</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: #0d0f13;
         font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  /* the tabs: radio + :checked, no script */
  .vtabs { display: flex; gap: 6px; margin: 0 0 16px; flex-wrap: wrap; }
  .vtabs label { padding: 5px 12px; border-radius: 6px; border: 1px solid #2b3140; background: #171a21;
                 color: #9aa5b8; font-size: 12px; cursor: pointer; user-select: none; }
  .vtabs label:hover { color: #cdd6e6; border-color: #3a4353; }
  #v-working:checked ~ .vtabs label[for="v-working"],
  #v-done:checked ~ .vtabs label[for="v-done"],
  #v-wait:checked ~ .vtabs label[for="v-wait"],
  #v-steps:checked ~ .vtabs label[for="v-steps"] { background: #2d3b55; border-color: #4a6da8; color: #fff; }
  input.vsel { position: absolute; opacity: 0; pointer-events: none; }
  .state { display: none; gap: 18px; align-items: flex-start; flex-wrap: wrap; }
  #v-working:checked ~ .body .s-working, #v-done:checked ~ .body .s-done,
  #v-wait:checked ~ .body .s-wait, #v-steps:checked ~ .body .s-steps { display: flex; }
  .pane { margin: 0; }
  figcaption { font-size: 10.5px; letter-spacing: .07em; text-transform: uppercase; color: #6f7b8d; margin: 0 0 6px 2px; }
  .frame { container-type: inline-size; border-radius: 6px; overflow: hidden; background: #1f1f1f;
           box-shadow: 0 0 0 1px rgba(255,255,255,.07); }
  .frame .kairo { height: auto; }
  .frame .scroll { overflow: visible; }
${CSS}
</style></head>
<body>
  <input class="vsel" type="radio" name="view" id="v-working" checked />
  <input class="vsel" type="radio" name="view" id="v-done" />
  <input class="vsel" type="radio" name="view" id="v-wait" />
  <input class="vsel" type="radio" name="view" id="v-steps" />
  <div class="vtabs">
    <label for="v-working">Working</label>
    <label for="v-done">Done</label>
    <label for="v-wait">Waiting for you</label>
    <label for="v-steps">Steps</label>
  </div>
  <div class="body">
  ${section("working", "working")}
  ${section("done", "done")}
  ${section("wait", "request")}
  ${section("steps", "steps")}
  </div>
</body></html>`;

const out = path.resolve(import.meta.dirname, "stage-4.html");
fs.writeFileSync(out, page, "utf8");
console.log(`wrote ${path.basename(out)} (${(page.length / 1024).toFixed(1)} KB)`);
