/** Real CSS, the model menu forced open — the state in your screenshot that spanned the panel. */
import * as fs from "node:fs";
import * as path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const main = fs.readFileSync(path.join(root, "media", "main.css"), "utf8");
const skin = fs.readFileSync(path.join(root, "media", "skin.css"), "utf8");
const VARS = fs.readFileSync(path.join(root, "preview", "build-real.mjs"), "utf8").match(/const VARS = `([^`]*)`/)[1];

const spark = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/></svg>`;
const chev = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg>`;
const opt = (sigil, label, blurb, sel = false) =>
  `<button class="modelopt${sel ? " selected" : ""}"><span class="modelsigil">${sigil}</span><span><strong>${label}</strong><small>${blurb}</small></span><span class="tick">${sel ? "✓" : ""}</span></button>`;

const body = `
<div class="stage"><main class="window">
  <header class="titlebar"><div class="brand"><div class="brandmark">${spark}</div><div class="brandline"><span class="brandname">KAIRO</span><span class="brandmeta">AI CODING AGENT</span></div></div>
    <div class="titleactions"><span class="health-dot"></span><button class="iconbtn">+</button><button class="iconbtn">↺</button><button class="iconbtn">⚙</button></div></header>
  <div class="workspacebar"><div class="crumbs"><span class="crumb-main">testingai</span></div><button class="filetrigger">Files &amp; diffs</button></div>
  <div class="content"><section class="view active">
    <div class="conversation">
      <div class="date-divider">NEW CHAT · TESTINGAI</div>
      <div class="msg assistant welcome-msg"><div class="msgmain"><div class="welcome-line">${spark}<span>Ready — this workspace is already mapped. What are we building?</span></div></div></div>
    </div>
    <div class="composer-wrap"><div class="composer">
      <textarea rows="1" placeholder="Describe what you want Kairo to plan…"></textarea>
      <div class="composerbottom">
        <div class="composercontrols">
          <button class="iconbtn" title="Attach">📎</button>
          <div class="modes"><button class="modebtn active">Build</button><button class="modebtn">Plan</button><button class="modebtn">Teach</button></div>
          <div class="modelwrap">
            <button class="modelbtn"><span class="modeldot"></span><span>META AI ANONYMOUS (EXPERIMENTAL)</span>${chev}</button>
            <div class="dropdown" id="modelDropdown" style="display:block">
              <div class="drop-label">Default model</div>
              ${opt("CG", "ChatGPT (experimental)", "Your selected Chrome tab · sends context to ChatGPT")}
              <div class="modelgroup selected">
                <button class="modelopt" data-group-pick="meta"><span class="modelsigil">MA</span><span><strong>Meta AI</strong><small>meta.ai — anonymous, your own login, or the WhatsApp bot</small></span><span class="tick"></span></button>
                <div class="variants"><button class="variant selected">Anonymous</button><button class="variant">Your login</button><button class="variant">WhatsApp</button></div>
              </div>
              ${opt("DS", "DeepSeek (experimental)", "DeepSeek web · your account · DeepThink toggle")}
              ${opt("OP", "Optus", "Fast analysis &amp; coordination")}
              ${opt("SN", "Sonnet", "Reasoning &amp; implementation")}
              ${opt("HK", "Haiku", "Focused tasks &amp; verification")}
              <label class="modelopt"><input type="checkbox" checked><span><strong>DeepThink</strong><small>DeepSeek reasoning · on/off per request</small></span><span class="tick"></span></label>
              <div id="deepseekConnectRow" class="modelopt" style="display:flex">
                <div class="accounts-summary">Your Chrome · Account 2 · Account 3 — 2 need a token</div>
                <button class="connect-btn ghost">+ Connect another account</button>
                <div class="ds-login"><input value='{"token":"eyJhbGciOi…","deviceId":"abc"}' aria-label="DeepSeek login JSON" /><div class="ds-login-actions"><button class="ds-mini">Cancel</button><button class="connect-btn">Save login</button></div></div>
                <button class="connect-btn ghost ok">Link Chrome profiles</button>
              </div>
            </div>
          </div>
        </div>
        <div class="composerend"><button class="iconbtn micbtn">🎤</button><button class="sendbtn">➤</button></div>
      </div>
    </div></div>
  </section></div>
</main></div>`;

const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><style>:root{${VARS}}
${main}
${skin}
</style></head><body class="kairo" data-text-size="md" data-notes-size="md">${body}</body></html>`;
fs.writeFileSync(path.join(root, "preview", "real-menu.html"), page, "utf8");
console.log("wrote preview/real-menu.html");
