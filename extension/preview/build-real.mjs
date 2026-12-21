/**
 * Renders the REAL media/main.css + media/skin.css against markup that uses the real class names
 * (preview/mock.mjs). Static, no JavaScript. Screenshot it at several widths to check the skin.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { shell } from "./mock.mjs";

const root = path.resolve(import.meta.dirname, "..");
const main = fs.readFileSync(path.join(root, "media", "main.css"), "utf8");
const skin = fs.readFileSync(path.join(root, "media", "skin.css"), "utf8");

/* the host injects these; the preview supplies Dark Modern values so the result is what VS Code shows */
const VARS = `--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#181818;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-disabledForeground:#6b6b6b;--vscode-icon-foreground:#cccccc;--vscode-panel-border:#2b2b2b;--vscode-widget-border:#313131;--vscode-widget-shadow:rgba(0,0,0,.36);--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-input-border:#3c3c3c;--vscode-input-placeholderForeground:#989898;--vscode-focusBorder:#0078d4;--vscode-button-background:#0078d4;--vscode-button-foreground:#ffffff;--vscode-button-hoverBackground:#026ec1;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#cccccc;--vscode-button-secondaryHoverBackground:#3c3c3c;--vscode-list-inactiveSelectionBackground:#37373d;--vscode-list-hoverBackground:#2a2d2e;--vscode-toolbar-hoverBackground:rgba(90,93,94,.31);--vscode-textCodeBlock-background:rgba(255,255,255,.06);--vscode-textLink-foreground:#4daafc;--vscode-editorWidget-background:#202020;--vscode-testing-iconPassed:#73c991;--vscode-charts-yellow:#cca700;--vscode-errorForeground:#f85149;--vscode-inputValidation-errorBackground:#5a1d1d;--vscode-gitDecoration-addedResourceForeground:#81b88b;--vscode-gitDecoration-deletedResourceForeground:#e5807e;--vscode-scrollbarSlider-background:rgba(121,121,121,.4);--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,.7);--vscode-font-size:13px;--vscode-editor-font-size:12px;--vscode-editor-font-family:ui-monospace,Menlo,Consolas,monospace;`;

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<title>Kairo · real stylesheet</title>
<style>:root{${VARS}}
${main}
${skin}
</style></head>
<body class="kairo" data-text-size="md" data-notes-size="md">${shell()}</body></html>`;

const out = path.join(root, "preview", "real-shell.html");
fs.writeFileSync(out, page, "utf8");
console.log(`wrote preview/real-shell.html (${(page.length / 1024).toFixed(1)} KB)`);
