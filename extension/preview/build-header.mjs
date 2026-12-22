/**
 * The real header markup (lifted straight out of webviewHtml.ts) with the real CSS, so what you
 * see here is what the panel draws: one row, workspace on the left, tools on the right, and the
 * ... menu open to show exactly which items live in it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const main = fs.readFileSync(path.join(root, "media", "main.css"), "utf8");
const skin = fs.readFileSync(path.join(root, "media", "skin.css"), "utf8");
const VARS = fs.readFileSync(path.join(root, "preview", "build-real.mjs"), "utf8").match(/const VARS = `([^`]*)`/)[1];

const html = fs.readFileSync(path.join(root, "src", "host", "webviewHtml.ts"), "utf8");
const header = html.slice(html.indexOf('<header class="titlebar">'), html.indexOf("</header>") + "</header>".length)
  .replace("${SPARK}", `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/></svg>`)
  .replace(">workspace<", ">deepseek_test<")
  .replace('id="newSessionBtn"', 'id="newSessionBtn" disabled')   // nothing to clear yet
  .replace('class="dropdown moremenu" id="moreMenu"', 'class="dropdown moremenu open" id="moreMenu"')
  .replace('<span class="menucount" id="fileCountLabel"></span>', '<span class="menucount" id="fileCountLabel">3</span>');

const body = `
<div class="stage"><main class="window">
  ${header}
  <div class="content"><section class="view active">
    <div class="conversation">
      <div class="date-divider">TODAY</div>
      <div class="msg assistant"><div class="avatar"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/></svg></div>
        <div class="msgmain"><div class="msghead"><span class="sender">Kairo</span><span class="time">just now</span></div>
          <div class="bubble"><p>Hey, I'm Kairo. I'm here to help you understand, plan, and build in this workspace.</p>
          <p>Tell me what you're working on. I'll map this workspace first, read the real files, and answer with specifics instead of guesses.</p></div></div></div>
    </div>
    <div class="composer-wrap"><div class="composer">
      <textarea rows="1" placeholder="Ask Kairo to plan, build, explain or debug…"></textarea>
      <div class="composerbottom">
        <div class="composercontrols">
          <button class="iconbtn" title="Attach">&#128206;</button>
          <div class="modes"><button class="modebtn">Build</button><button class="modebtn active">Plan</button><button class="modebtn">Teach</button></div>
          <div class="modelwrap"><button class="modelbtn"><span class="modeldot"></span><span>META AI · ANONYMOUS</span></button></div>
        </div>
        <div class="composerend"><button class="iconbtn micbtn">&#127908;</button><button class="sendbtn">&#10148;</button></div>
      </div>
    </div></div>
  </section></div>
</main></div>`;

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><style>:root{${VARS}}
html,body{margin:0;min-height:100%;background:#0b0e14}
body{display:block;padding:0}
.window{width:100%;max-width:none;height:640px;border:0;border-radius:0;box-shadow:none}
${main.replace(/<\/?style[^>]*>/g, "")}
${skin.replace(/<\/?style[^>]*>/g, "")}
</style></head><body class="kairo">${body}</body></html>`;

fs.writeFileSync(path.join(root, "preview", "real-header.html"), page);
console.log("wrote preview/real-header.html");
