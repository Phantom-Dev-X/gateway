/**
 * The mock chat used by the preview sheets. Class names are the ones the real webview emits
 * (src/webview/**), so the real media/main.css styles it exactly as it styles the extension.
 */
export const SPARK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M17.7 6.3l-2.8 2.8M9.1 14.9l-2.8 2.8"/></svg>`;
const ic = {
  user: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="8" r="3.4"/><path d="M5 20c1.6-3.6 4-5.2 7-5.2s5.4 1.6 7 5.2"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h7M14.5 5.5l4 4L9 19H5v-4z"/></svg>`,
  terminal: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m4 6 6 6-6 6M12 18h8"/></svg>`,
};

export function shell({ title = "Fix the login form", activeView = "chat" } = {}) {
  return `
<div class="stage">
  <main class="window" aria-label="Kairo AI coding agent">
    <header class="titlebar">
      <div class="brand"><div class="brandmark">${SPARK}</div><div class="brandline"><span class="brandname">KAIRO</span><span class="brandmeta">AI CODING AGENT</span></div></div>
      <div class="titleactions">
        <span class="health-dot"></span>
        <button class="iconbtn" title="New session"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></button>
        <button class="iconbtn" title="Chats"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 12a9 9 0 1 0 2.6-6.3L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg></button>
        <button class="iconbtn" title="Settings"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="3.5"/></svg></button>
      </div>
    </header>

    <div class="workspacebar"><div class="crumbs">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5v-9Z"/></svg>
      <span class="crumb-main">my-app</span>
    </div><button class="filetrigger"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 4h14v16H5zM8 8h8M8 12h5"/></svg><span>Files &amp; diffs</span></button></div>

    <div class="content">
      <section class="view active" id="chatView">
        <div class="conversation">
          <div class="date-divider">TODAY</div>

          <div class="msg user"><div class="msgmain">
            <div class="msghead"><span class="sender">You</span></div>
            <div class="userbubble">the login form looks broken on narrow screens, can you fix it and check the tests pass</div>
            <div class="msg-attachments"><span>📎 src/Login.tsx</span></div>
            <div class="msgfoot"><span class="msgactions"></span><span class="time">14:02</span></div>
          </div><div class="avatar">${ic.user}</div></div>

          <div class="msg assistant"><div class="avatar">${SPARK}</div><div class="msgmain">
            <div class="msghead"><span class="sender">Kairo</span><span class="modechip">BUILD</span></div>
            <div class="thinking-bubble"><span class="thinking-mark"><i></i><i></i><i></i></span><span class="thinking-caption">Looking at the form layout…</span></div>
            <div class="worklog expanded">
              <button class="worklog-head" type="button"><span class="workpulse"></span><span class="worktitle">Working</span><span class="workstate">In progress</span><svg class="workchev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button>
              <div class="workbody">
                <div class="workrow ok"><span class="rowstate">✓</span><span class="rowlabel">Read src/Login.tsx</span><span class="rowdetail">212 lines</span></div>
                <div class="workrow ok"><span class="rowstate">✓</span><span class="rowlabel">Searched for flex-wrap</span><span class="rowdetail">2 hits</span></div>
                <div class="workrow run"><span class="rowstate">…</span><span class="rowlabel">Editing src/Login.tsx</span><span class="rowdetail">2 changes</span></div>
              </div>
            </div>
            <div class="bubble"><p>The form row never wraps, so on a narrow panel the inputs shrink below a usable width. Two changes fix it:</p>
              <div class="code-block"><div class="code-head"><span>tsx</span><button type="button" data-copy>Copy</button></div><pre><code>&lt;div className="form-row flex-wrap gap-3"&gt;
  &lt;Input className="min-w-0 flex-1" /&gt;
&lt;/div&gt;</code></pre></div>
              <p>Then I re-ran the tests in <span class="fileref">src/Login.test.tsx:42</span> — all green.</p>
            </div>
            <div class="msgfoot"><span class="time">14:04</span><span class="msgmodel" title="Answered by DeepSeek">DeepSeek</span><span class="msgactions"></span></div>
          </div></div>

          <div class="interaction-card approval">
            <div class="interaction-head">${ic.edit}<span>File edit</span><span class="approval-state">NEEDS APPROVAL</span></div>
            <div class="interaction-body">
              <p class="interaction-desc">Kairo wants to edit this file. Allowing it covers more edits to this file in this request.</p>
              <div class="copy-wrap"><button type="button" class="mini-copy" data-copy>Copy</button><div class="args-preview" data-copy-src>src/Login.tsx

Replace:
&lt;div className="form-row"&gt;

With:
&lt;div className="form-row flex-wrap gap-3"&gt;</div></div>
              <div class="approval-actions"><button class="btn primary small">Allow</button><button class="btn danger small">Deny</button></div>
            </div>
          </div>

          <div class="interaction-card terminal">
            <div class="interaction-head">${ic.terminal}<span>Terminal command</span><span class="approval-state">DONE</span></div>
            <div class="interaction-body">
              <p class="interaction-desc">Kairo wants to run this command. Review it and the working directory before allowing it.</p>
              <div class="terminal-command copy-wrap"><button type="button" class="mini-copy" data-copy>Copy</button><span class="prompt">$</span> <span data-copy-src>npm test -- Login</span></div>
              <div class="terminal-meta"><span>Workspace: .</span><span>One-time action</span></div>
              <div class="terminal-output copy-wrap"><div class="terminal-output-head"><span>TERMINAL OUTPUT</span><span class="terminal-output-tools"><button class="mini-copy inline" data-copy>Copy</button><span>EXIT 0</span></span></div><pre data-copy-src>✓ src/Login.test.tsx (6 tests) 412ms
Test Files  1 passed (1)
     Tests  6 passed (6)</pre></div>
            </div>
          </div>
        </div>

        <div class="composer-wrap">
          <div class="composer">
            <textarea id="promptInput" placeholder="Ask Kairo to plan, build, explain or debug…"></textarea>
            <div class="composerbottom">
              <div class="composercontrols">
                <button class="iconbtn" title="Attach a file or image"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="m9 12.5 6.7-6.7a3 3 0 0 1 4.2 4.2l-8.5 8.5a5 5 0 0 1-7.1-7.1l8.5-8.5"/></svg></button>
                <div class="modes"><button class="modebtn active">Build</button><button class="modebtn">Plan</button><button class="modebtn">Teach</button></div>
                <div class="modelwrap"><button class="modelbtn"><span class="modeldot"></span><span>DeepSeek</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button></div>
              </div>
              <div class="composerend">
                <button class="iconbtn micbtn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg></button>
                <button class="sendbtn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 14-7-5 14-2-6-7-1Z"/><path d="m12 13 7-8"/></svg></button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </main>
</div>`;
}
