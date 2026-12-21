/** Real CSS, with a waiting request docked above the composer — the state you'll see while it waits. */
import * as fs from "node:fs";
import * as path from "node:path";
import { shell } from "./mock.mjs";

const root = path.resolve(import.meta.dirname, "..");
const main = fs.readFileSync(path.join(root, "media", "main.css"), "utf8");
const skin = fs.readFileSync(path.join(root, "media", "skin.css"), "utf8");
const VARS = fs.readFileSync(path.join(root, "preview", "build-real.mjs"), "utf8").match(/const VARS = `([^`]*)`/)[1];

let body = shell();
const start = body.indexOf('<div class="interaction-card approval">');
const end = body.indexOf('<div class="interaction-card terminal">');
const card = body.slice(start, end);
body = body.slice(0, start) + body.slice(end);          // lift the approval card out of the thread
body = body.replace('<div class="composer">',
  `<div class="dock-requests" id="dockRequests">${card}</div>\n<div class="composer">`);

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />
<title>Kairo · request docked</title>
<style>:root{${VARS}}
${main}
${skin}
</style></head>
<body class="kairo" data-text-size="md" data-notes-size="md">${body}</body></html>`;
fs.writeFileSync(path.join(root, "preview", "real-dock.html"), page, "utf8");
console.log("wrote preview/real-dock.html");
