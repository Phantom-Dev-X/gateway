/** Proposal for a VS Code-native Kairo panel. Reads ONLY --vscode-* variables. */
export const SPARK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3.5M12 17.5V21M3 12h3.5M17.5 12H21M6.1 6.1l2.5 2.5M15.4 15.4l2.5 2.5M17.9 6.1l-2.5 2.5M8.6 15.4l-2.5 2.5"/></svg>`;
const i = {
  plus: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>`,
  history: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.2v2.9h2.9"/><path d="M8 5.2V8l2 1.2"/></svg>`,
  settings: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="2.1"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1" opacity=".8"/></svg>`,
  files: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3.5 2.5h6l3 3v8h-9z"/><path d="M9.3 2.6v3.1h3"/></svg>`,
  attach: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M6.2 8.4l3.9-3.9a2 2 0 0 1 2.8 2.8l-5 5a3.2 3.2 0 0 1-4.5-4.5l4.9-4.9"/></svg>`,
  chev: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>`,
  send: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M2.2 2.4 14 8 2.2 13.6l1.7-4.9 5.1-.7-5.1-.7z"/></svg>`,
  stop: `<svg viewBox="0 0 16 16" fill="currentColor"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/></svg>`,
  mic: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><rect x="6.2" y="2" width="3.6" height="7" rx="1.8"/><path d="M3.6 7.4a4.4 4.4 0 0 0 8.8 0M8 12v2"/></svg>`,
  copy: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="5.5" y="5.5" width="7" height="7" rx="1"/><path d="M10.5 3.5h-6a1 1 0 0 0-1 1v6"/></svg>`,
  edit: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 13.5h3l8-8-3-3-8 8z"/></svg>`,
  term: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="m3 4.5 3.5 3.5L3 11.5M8.5 12h4"/></svg>`,
  check: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.5 3 3 6-7"/></svg>`,
  list: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M5.5 4.5h8M5.5 8h8M5.5 11.5h8M2.8 4.5h.01M2.8 8h.01M2.8 11.5h.01"/></svg>`,
  close: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/></svg>`,
  down: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M8 3.5v9M4.5 9 8 12.5 11.5 9"/></svg>`,
};

export const CSS = `
/* Kairo, VS Code-native: everything comes from the host theme. Nothing here is Kairo-branded
   except the spark and the word Kairo. No window frame, no shadow, no fixed size. */
.kairo, .kairo * { box-sizing: border-box; }
.kairo {
  background: var(--vscode-editor-background, #1f1f1f);
  color: var(--vscode-foreground, #ccc);
  font-family: var(--vscode-font-family, system-ui, -apple-system, "Segoe UI", sans-serif);
  font-size: var(--vscode-font-size, 13px);
  line-height: 1.5;
  height: 100%;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}
.kairo :is(button, textarea, input) { font: inherit; color: inherit; }
.kairo :where(svg) { width: 14px; height: 14px; flex: none; }
/* :where() keeps this reset at zero specificity, so .btn.primary / .send / hover states always win. */
.kairo :where(button) { cursor: pointer; background: none; border: 0; padding: 0; color: inherit; font: inherit; }
.kairo :focus-visible { outline: 1px solid var(--vscode-focusBorder, #0078d4); outline-offset: -1px; }
.kairo ::-webkit-scrollbar { width: 10px; height: 10px; }
.kairo ::-webkit-scrollbar-thumb { background: var(--vscode-scrollbarSlider-background, rgba(121,121,121,.4)); border-radius: 0; }
.kairo ::-webkit-scrollbar-thumb:hover { background: var(--vscode-scrollbarSlider-hoverBackground, rgba(100,100,100,.7)); }

.panel { height: 100%; display: flex; flex-direction: column; min-width: 0; }

/* ── toolbar: 32px, like a view title ─────────────────────────────────────── */
.toolbar {
  height: 32px; flex: none; display: flex; align-items: center; gap: 6px;
  padding: 0 6px 0 12px;
  border-bottom: 1px solid var(--vscode-panel-border, #2b2b2b);
  background: var(--vscode-sideBar-background, #181818);
}
.brand { display: flex; align-items: center; gap: 7px; min-width: 0; }
.brand svg { width: 13px; height: 13px; flex: none; color: var(--vscode-textLink-foreground, #4daafc); }
.brand b { font-size: 11px; font-weight: 600; letter-spacing: .07em; text-transform: uppercase;
           color: var(--vscode-sideBarTitle-foreground, var(--vscode-foreground, #ccc)); }
.tb-actions { margin-left: auto; display: flex; align-items: center; gap: 1px; }
.iconbtn { width: 22px; height: 22px; display: grid; place-items: center; border-radius: 4px;
           color: var(--vscode-icon-foreground, var(--vscode-foreground, #ccc)); opacity: .85; }
.iconbtn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,.31)); opacity: 1; }
.iconbtn svg { width: 14px; height: 14px; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-testing-iconPassed, #73c991);
       margin-right: 4px; box-shadow: 0 0 0 2px color-mix(in srgb, var(--vscode-testing-iconPassed, #73c991) 22%, transparent); }

/* ── context strip: the real breadcrumb, no invented window chrome ─────────── */
.contextbar {
  height: 24px; flex: none; display: flex; align-items: center; gap: 4px;
  padding: 0 10px; font-size: 11px;
  color: var(--vscode-descriptionForeground, #9d9d9d);
  background: var(--vscode-editor-background, #1f1f1f);
  border-bottom: 1px solid var(--vscode-panel-border, #2b2b2b);
}
.contextbar .crumb { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.contextbar .sep { opacity: .5; }
.contextbar .fileref { color: var(--vscode-foreground, #ccc); }
.ctx-btn { margin-left: auto; display: flex; align-items: center; gap: 4px; padding: 1px 5px;
           border-radius: 3px; color: var(--vscode-textLink-foreground, #4daafc); font-size: 11px; }
.ctx-btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,.31)); }
.ctx-btn svg { width: 12px; height: 12px; }

/* ── transcript ───────────────────────────────────────────────────────────── */
.scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; position: relative; }
.thread { padding: 14px 14px 6px; display: flex; flex-direction: column; gap: 16px; max-width: 860px; margin: 0 auto; }
@container (max-width: 460px) { .thread { padding: 12px 10px 4px; gap: 14px; } }

.day { display: flex; align-items: center; gap: 8px; font-size: 10px; letter-spacing: .08em;
       text-transform: uppercase; color: var(--vscode-descriptionForeground, #9d9d9d); }
.day:before, .day:after { content: ""; height: 1px; flex: 1; background: var(--vscode-panel-border, #2b2b2b); }

/* user: right-aligned bubble, the convention every chat app uses */
.turn.me { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; }
.bubble-me { max-width: 86%; width: fit-content; padding: 7px 11px; border-radius: 10px 10px 3px 10px;
  background: var(--vscode-list-inactiveSelectionBackground, #37373d);
  border: 1px solid var(--vscode-input-border, transparent); }
.bubble-text { white-space: pre-wrap; word-break: break-word; }
.bubble-me .atts { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
.att { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; padding: 2px 7px 2px 5px;
  border: 1px solid rgba(127,127,127,.34); border-radius: 5px; background: rgba(127,127,127,.16);
  color: var(--vscode-foreground, #ccc); max-width: 100%; }
.att svg { width: 12px; height: 12px; opacity: .8; }
.att span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* assistant: no bubble, plain full-width text — the other universal convention */
.turn.ai { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.who { display: flex; align-items: center; gap: 6px; font-size: 11px;
       color: var(--vscode-descriptionForeground, #9d9d9d); }
.who svg { width: 12px; height: 12px; color: var(--vscode-textLink-foreground, #4daafc); }
.who b { color: var(--vscode-foreground, #ccc); font-weight: 600; font-size: 11.5px; }
.who .sep { opacity: .45; }
.body :is(p, ul, ol) { margin: 0 0 8px; }
.body :is(p, ul, ol):last-child { margin-bottom: 0; }
.body ul, .body ol { padding-left: 20px; }
.body li { margin: 2px 0; }
.body a { color: var(--vscode-textLink-foreground, #4daafc); text-decoration: none; }
.body a:hover { text-decoration: underline; }
.body strong { font-weight: 600; }
.body .ref { color: var(--vscode-textLink-foreground, #4daafc); border-bottom: 1px dotted currentColor; }

/* activity: one quiet line you can open, instead of a big "worklog" box */
/* Activity rows: one collapsed line per stage, interleaved in the transcript, exactly like the
   reference: "Thought for 21s", "Ran 1 command", "Thought for 2s"… each opens in place. */
.act { font-size: 11.5px; }
.act > summary { display: flex; align-items: center; gap: 6px; list-style: none; cursor: pointer;
  width: fit-content; max-width: 100%; padding: 1px 6px 1px 0; border-radius: 4px; color: var(--vscode-foreground, #ccc); }
.act > summary::-webkit-details-marker { display: none; }
.act > summary:hover { color: var(--vscode-foreground, #ccc); }
.act > summary:hover .tlab { text-decoration: underline; text-underline-offset: 2px; }
.act .tchev { width: 10px; height: 10px; color: var(--vscode-descriptionForeground, #9d9d9d); transition: transform .12s; flex: none; }
.act[open] .tchev { transform: rotate(90deg); }
.act .tlab { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.act .tmeta { color: var(--vscode-descriptionForeground, #9d9d9d); font-size: 10.5px; flex: none; }
.act .tic { width: 12px; height: 12px; opacity: .8; flex: none; }
.act .pulse { width: 5px; height: 5px; border-radius: 50%; flex: none;
  background: var(--vscode-textLink-foreground, #4daafc); animation: kp 1.4s ease-in-out infinite; }
@keyframes kp { 0%,100% { opacity: .35 } 50% { opacity: 1 } }
.act-body { margin: 3px 0 5px 4px; padding-left: 10px; border-left: 1px solid var(--vscode-panel-border, #2b2b2b);
  color: var(--vscode-descriptionForeground, #9d9d9d); font-size: 11.5px; line-height: 1.55; }
.act-body p { margin: 0; }
.act-body .cmdline { color: var(--vscode-foreground, #ccc); font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); font-size: 11.5px; }
.act-body pre { margin: 3px 0 0; padding: 0; background: none; white-space: pre-wrap; font-size: 11px;
  font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); }

/* Live strip: what Kairo is doing right now, pinned at the top while it works, gone when it's done. */
.live { flex: none; display: flex; align-items: center; gap: 7px; padding: 4px 12px;
  font-size: 11.5px; color: var(--vscode-descriptionForeground, #9d9d9d);
  background: var(--vscode-sideBar-background, #181818);
  border-bottom: 1px solid var(--vscode-panel-border, #2b2b2b); }
.live b { color: var(--vscode-foreground, #ccc); font-weight: 600; }
.live .live-meta { margin-left: auto; font-size: 10.5px; }
.live .pulse { width: 5px; height: 5px; border-radius: 50%; flex: none;
  background: var(--vscode-textLink-foreground, #4daafc); animation: kp 1.4s ease-in-out infinite; }
.steps { display: flex; flex-direction: column; gap: 3px; }
.step { display: flex; align-items: baseline; gap: 6px; font-size: 11.5px; min-width: 0; }
.step .ok { color: var(--vscode-testing-iconPassed, #73c991); flex: none; }
.step .ok svg { width: 10px; height: 10px; }
.step .lab { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.step .det { margin-left: auto; color: var(--vscode-descriptionForeground, #9d9d9d); font-size: 11px; flex: none; }

/* code: host code-block colour, hairline border, copy on hover */
.code { border: 1px solid var(--vscode-widget-border, #313131); border-radius: 5px; overflow: hidden;
  background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.1)); margin: 8px 0; }
.code-head { display: flex; align-items: center; gap: 6px; padding: 2px 4px 2px 9px;
  border-bottom: 1px solid var(--vscode-widget-border, #313131); font-size: 10.5px;
  color: var(--vscode-descriptionForeground, #9d9d9d); min-height: 24px; }
.code-head .lang { letter-spacing: .04em; }
.code-head .mini { margin-left: auto; }
.code pre { margin: 0; padding: 8px 9px; overflow-x: auto; font-size: 12px; line-height: 1.55;
  font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); }

.mini { display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 5px; border-radius: 3px;
  color: var(--vscode-descriptionForeground, #9d9d9d); font-size: 11px; }
.mini:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,.31)); color: var(--vscode-foreground, #ccc); }
.mini svg { width: 12px; height: 12px; }

.foot { display: flex; align-items: center; gap: 8px; font-size: 10.5px;
  color: var(--vscode-descriptionForeground, #9d9d9d); opacity: 0; transition: opacity .12s; }
.turn:hover .foot, .foot:focus-within { opacity: 1; }
.foot .acts-row { display: flex; gap: 1px; }
.foot .meta { margin-left: auto; }

/* cards: bordered widget, not a glowing panel */
.card { border: 1px solid var(--vscode-widget-border, #313131); border-radius: 5px;
  background: var(--vscode-editorWidget-background, #202020); overflow: hidden; }
.card-head { display: flex; align-items: center; gap: 7px; min-height: 28px; padding: 0 9px;
  border-bottom: 1px solid var(--vscode-widget-border, #313131); font-weight: 600; font-size: 12px; }
.card-head svg { width: 13px; height: 13px; flex: none; color: var(--vscode-descriptionForeground, #9d9d9d); }
.badge { margin-left: auto; font-size: 9.5px; font-weight: 700; letter-spacing: .07em; text-transform: uppercase;
  padding: 1px 5px; border-radius: 3px; }
.badge.wait { color: var(--vscode-charts-yellow, #cca700); border: 1px solid currentColor; }
.badge.done { color: var(--vscode-testing-iconPassed, #73c991); border: 1px solid currentColor; }
.badge.fail { color: var(--vscode-errorForeground, #f85149); border: 1px solid currentColor; }
.card-body { padding: 9px 10px; display: flex; flex-direction: column; gap: 8px; }
.card-desc { margin: 0; font-size: 11.5px; color: var(--vscode-descriptionForeground, #9d9d9d); }
.mono { font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); font-size: 12px; }
.snippet { border: 1px solid var(--vscode-widget-border, #313131); border-radius: 4px;
  background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.1));
  padding: 6px 8px; margin: 0; max-height: 132px; overflow: auto; white-space: pre-wrap; }
.cmd { display: flex; gap: 6px; align-items: baseline; border-radius: 4px; padding: 5px 7px;
  background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.1));
  border: 1px solid var(--vscode-widget-border, #313131); word-break: break-all; }
.cmd .sigil { color: var(--vscode-testing-iconPassed, #73c991); user-select: none; }
.cmd-meta { display: flex; gap: 10px; font-size: 10.5px; color: var(--vscode-descriptionForeground, #9d9d9d); }
.out { border: 1px solid var(--vscode-widget-border, #313131); border-radius: 4px; overflow: hidden;
  background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.1)); }
.out > summary { display: flex; align-items: center; gap: 6px; list-style: none; cursor: pointer; padding: 4px 7px;
  font-size: 11px; color: var(--vscode-descriptionForeground, #9d9d9d); }
.out > summary::-webkit-details-marker { display: none; }
.out > summary:hover { color: var(--vscode-foreground, #ccc); }
.out > summary svg { width: 10px; height: 10px; transition: transform .12s; }
.out[open] > summary svg { transform: rotate(90deg); }
.out[open] > summary { border-bottom: 1px solid var(--vscode-widget-border, #313131); }
.out .outmeta { margin-left: auto; }
.out pre { margin: 0; padding: 6px 8px; overflow: auto; max-height: 120px; font-size: 11.5px; line-height: 1.5;
  font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); }
.card-actions { display: flex; align-items: center; gap: 6px; }
.card-actions .spacer { flex: 1; }
.btn { height: 24px; padding: 0 11px; border-radius: 2px; font-size: 12px;
  border: 1px solid transparent; display: inline-flex; align-items: center; gap: 5px; }
.btn.primary { background: var(--vscode-button-background, #0078d4); color: var(--vscode-button-foreground, #fff); }
.btn.primary:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
.btn.secondary { background: var(--vscode-button-secondaryBackground, #313131); color: var(--vscode-button-secondaryForeground, #ccc); }
.btn.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, #3c3c3c); }
.remember { display: inline-flex; align-items: center; gap: 5px; font-size: 11px;
  color: var(--vscode-descriptionForeground, #9d9d9d); user-select: none; }
.remember input { accent-color: var(--vscode-button-background, #0078d4); margin: 0; }

/* ── composer, pinned: the one place you type, always in the same spot ─────── */
.dock { flex: none; padding: 0 12px 8px; background: var(--vscode-editor-background, #1f1f1f); }
.dock-inner { max-width: 860px; margin: 0 auto; position: relative; }
.jump { position: absolute; left: 50%; transform: translateX(-50%); top: -30px;
  height: 22px; padding: 0 9px; display: inline-flex; align-items: center; gap: 5px; font-size: 11px;
  border-radius: 11px; border: 1px solid var(--vscode-widget-border, #313131);
  background: var(--vscode-button-secondaryBackground, #313131); color: var(--vscode-button-secondaryForeground, #ccc);
  box-shadow: 0 2px 6px rgba(0,0,0,.25); }
.jump svg { width: 11px; height: 11px; }
.composer { border: 1px solid var(--vscode-input-border, #3c3c3c); border-radius: 6px;
  background: var(--vscode-input-background, #313131); transition: border-color .1s, box-shadow .1s; }
.composer:focus-within { border-color: var(--vscode-focusBorder, #0078d4);
  box-shadow: 0 0 0 1px var(--vscode-focusBorder, #0078d4); }
.composer textarea { display: block; width: 100%; border: 0; outline: 0; resize: none; background: none;
  padding: 7px 9px 0; min-height: 30px; max-height: 160px; font-size: 13px; line-height: 1.45;
  color: var(--vscode-input-foreground, #ccc); }
.composer textarea::placeholder { color: var(--vscode-input-placeholderForeground, #989898); }
.crow { display: flex; align-items: center; gap: 2px; padding: 3px 5px 4px 4px; }
.chipbtn { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 6px; border-radius: 4px;
  font-size: 11.5px; color: var(--vscode-descriptionForeground, #9d9d9d); }
.chipbtn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,.31)); color: var(--vscode-foreground, #ccc); }
.chipbtn svg { width: 10px; height: 10px; opacity: .8; }
.chipbtn.on { color: var(--vscode-foreground, #ccc); }
.chipbtn .k { font-weight: 600; }
.send { width: 26px; height: 26px; margin-left: 3px; border-radius: 4px; display: grid; place-items: center;
  background: var(--vscode-button-background, #0078d4); color: var(--vscode-button-foreground, #fff); }
.send:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
.send svg { width: 13px; height: 13px; }
.send.stop { background: var(--vscode-inputValidation-errorBackground, #5a1d1d); color: var(--vscode-errorForeground, #f85149);
  border: 1px solid var(--vscode-errorForeground, #f85149); }
.hint { font-size: 10.5px; color: var(--vscode-descriptionForeground, #9d9d9d); padding: 5px 2px 0;
  display: flex; gap: 6px; align-items: center; }
.hint kbd { font: inherit; border: 1px solid var(--vscode-widget-border, #313131); border-radius: 3px; padding: 0 3px; }

/* narrow: the same layout, less decoration */
@container (max-width: 420px) {
  .dock { padding: 0 8px 6px; }
  .brand b { display: none; }
  .bubble-me { max-width: 92%; }
  .chipbtn.model { display: none; }
  .hint { display: none; }
}

/* ── the "now" zone above the composer ─────────────────────────────────────────────────────
   Everything that needs you, or explains what just happened, lives here: the transcript stays a
   clean record, and you never scroll to find a button or a step list. */

.dock .req { border: 1px solid var(--vscode-widget-border, #313131);
  border-left: 2px solid var(--vscode-charts-yellow, #cca700); border-radius: 6px;
  background: var(--vscode-editorWidget-background, #202020); margin-bottom: 7px; overflow: hidden; }
.req-head { display: flex; align-items: center; gap: 6px; padding: 5px 8px; font-size: 12px; font-weight: 600;
  border-bottom: 1px solid var(--vscode-widget-border, #313131); }
.req-head svg { width: 13px; height: 13px; color: var(--vscode-descriptionForeground, #9d9d9d); }
.req-file { font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace);
  font-weight: 400; font-size: 11.5px; color: var(--vscode-descriptionForeground, #9d9d9d);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.req-count { font-size: 10.5px; color: var(--vscode-descriptionForeground, #9d9d9d); margin-left: 2px; }
.req-body { padding: 7px 9px 8px; display: flex; flex-direction: column; gap: 7px; }
.req-diff { margin: 0; padding: 6px 8px; border-radius: 4px; max-height: 96px; overflow: auto;
  background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.09));
  border: 1px solid var(--vscode-widget-border, #313131); font-size: 11.5px; line-height: 1.5;
  font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); }
.req-diff .del { color: var(--vscode-gitDecoration-deletedResourceForeground, #e5807e); }
.req-diff .add { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
.req-actions { display: flex; align-items: center; gap: 6px; }
.req-actions .spacer { flex: 1; }

/* steps sheet: every step of the chat in one place, opened on demand */
.sheet { border: 1px solid var(--vscode-widget-border, #313131); border-radius: 6px;
  background: var(--vscode-editorWidget-background, #202020); margin-bottom: 7px; overflow: hidden; }
.sheet-head { display: flex; align-items: center; gap: 6px; padding: 4px 6px 4px 9px;
  border-bottom: 1px solid var(--vscode-widget-border, #313131); font-size: 11.5px; }
.sheet-head b { font-weight: 600; }
.sheet-head .sub { color: var(--vscode-descriptionForeground, #9d9d9d); font-size: 10.5px; }
.sheet-head .x { margin-left: auto; width: 20px; height: 20px; display: grid; place-items: center; border-radius: 3px;
  color: var(--vscode-descriptionForeground, #9d9d9d); }
.sheet-head .x:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,.31)); color: var(--vscode-foreground, #ccc); }
.sheet-body { max-height: 196px; overflow-y: auto; padding: 4px 0 5px; }
.sheet-group { padding: 3px 9px; font-size: 10px; letter-spacing: .07em; text-transform: uppercase;
  color: var(--vscode-descriptionForeground, #9d9d9d); }
.srow { display: flex; align-items: baseline; gap: 6px; padding: 2px 9px 2px 12px; font-size: 11.5px; }
.srow:hover { background: var(--vscode-list-hoverBackground, rgba(90,93,94,.2)); }
.srow .ok { color: var(--vscode-testing-iconPassed, #73c991); flex: none; }
.srow .ok svg { width: 10px; height: 10px; }
.srow .lab { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.srow .det { margin-left: auto; color: var(--vscode-descriptionForeground, #9d9d9d); font-size: 10.5px; flex: none; }
.sheet-foot { border-top: 1px solid var(--vscode-widget-border, #313131); padding: 3px 6px; display: flex; gap: 2px; }

/* a finished request leaves one quiet line in the transcript, not a whole card */
.logline { display: flex; align-items: center; gap: 6px; font-size: 11.5px; padding-left: 1px;
  color: var(--vscode-descriptionForeground, #9d9d9d); }
.logline .ok { color: var(--vscode-testing-iconPassed, #73c991); flex: none; }
.logline .ok svg { width: 11px; height: 11px; }
.logline .mono { font-size: 11px; color: var(--vscode-foreground, #ccc); }
.logline .when { margin-left: auto; font-size: 10.5px; opacity: .8; }

/* the collapsed thinking line is the only trace left in the transcript; its step count is the way in */
.think > summary .tcount { display: inline-flex; align-items: center; gap: 3px; font-size: 10.5px;
  padding: 0 4px; border-radius: 3px; border: 1px solid transparent; }
.think > summary:hover .tcount { border-color: var(--vscode-widget-border, #313131);
  background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,.25)); color: var(--vscode-foreground, #ccc); }
.think .tcount svg { width: 9px; height: 9px; }
`;

/* ── the panel ───────────────────────────────────────────────────────────────────────────────
   state: "working"  → live strip at the top + stage rows as they happen
          "done"     → the same work folded into ONE row at the bottom of the message
          "request"  → a request docked above the composer
          "steps"    → the steps sheet open above the composer                            */

const chev = `<svg class="tchev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="m6 4 4 4-4 4"/></svg>`;
const brain = `<svg class="tic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M6.2 2.6a2 2 0 0 0-2 2v.3a1.8 1.8 0 0 0-.6 3.1 1.8 1.8 0 0 0 .6 3.1v.3a2 2 0 0 0 4 0V2.6a2 2 0 0 0-2-2Z"/><path d="M9.8 2.6a2 2 0 0 1 2 2v.3a1.8 1.8 0 0 1 .6 3.1 1.8 1.8 0 0 1-.6 3.1v.3a2 2 0 0 1-4 0"/></svg>`;

const stageRow = (kind, label, meta = "", body = "", open = false) => `
        <details class="act"${open ? " open" : ""}>
          <summary>${chev}${kind === "cmd" ? `<span class="tic" style="display:grid;place-items:center">${i.term}</span>` : kind === "edit" ? `<span class="tic" style="display:grid;place-items:center">${i.edit}</span>` : brain}<span class="tlab">${label}</span>${meta ? `<span class="tmeta">${meta}</span>` : ""}</summary>
          ${body ? `<div class="act-body">${body}</div>` : ""}
        </details>`;

const doneWork = (label, meta) => `
        <details class="act">
          <summary>${chev}${brain}<span class="tlab">${label}</span><span class="tmeta">${meta}</span></summary>
          <div class="act-body">
            ${stageRow("think", "Thought for 21s", "", "<p>Read the form first to see why it breaks.</p>")}
            ${stageRow("cmd", "Ran 1 command", "exit 0", '<p class="cmdline">$ npm test -- Login</p>')}
            ${stageRow("edit", "Edited src/Login.tsx", "2 changes", "<p>Row wraps now; inputs flex.</p>")}
            ${stageRow("think", "Thought for 2s")}
            ${stageRow("cmd", "Ran 1 command", "exit 0", '<p class="cmdline">$ npm test -- Login</p>')}
          </div>
        </details>`;

const workingStages = `
        ${stageRow("think", "Thought for 21s", "", "<p>The form row never wraps, so the inputs shrink past a usable width on a narrow panel. Wrapping the row and letting each input flex fixes it.</p>")}
        ${stageRow("cmd", "Ran 1 command", "exit 0", '<p class="cmdline">$ npm test -- Login</p><pre>✓ src/Login.test.tsx (6 tests) 412ms</pre>')}
        ${stageRow("think", "Thought for 2s")}
        <details class="act"><summary><span class="tchev" style="opacity:.4">${""}</span><span class="pulse"></span><span class="tlab">Running npm test -- Login…</span></summary></details>`;

const liveStrip = () => `
  <div class="live"><span class="pulse"></span><span><b>Kairo is working</b> · editing src/Login.tsx</span><span class="live-meta">3 steps · 12s</span></div>`;

const requestDock = () => `
      <div class="req">
        <div class="req-head">${i.edit}<span>Edit file</span><span class="req-file">src/Login.tsx</span>
          <span class="badge wait" style="margin-left:auto">Needs approval</span><span class="req-count">1 of 2</span></div>
        <div class="req-body">
          <pre class="req-diff"><span class="del">- &lt;div className="form-row"&gt;</span>
<span class="add">+ &lt;div className="form-row flex-wrap gap-3"&gt;</span></pre>
          <div class="req-actions">
            <label class="remember"><input type="checkbox" /> Always allow this file in this chat</label>
            <span class="spacer"></span>
            <button class="btn secondary">Deny</button>
            <button class="btn primary">Allow</button>
          </div>
        </div>
      </div>`;

const stepsSheet = () => `
      <div class="sheet">
        <div class="sheet-head">${i.history}<b>Steps</b><span class="sub">this chat · 6 actions</span><button class="x">${i.close}</button></div>
        <div class="sheet-body">
          <div class="sheet-group">This turn · running · 3 of 4</div>
          <div class="srow"><span class="ok">${i.check}</span><span class="lab">Thought for 21s</span><span class="det">18 words</span></div>
          <div class="srow"><span class="ok">${i.check}</span><span class="lab">Ran <span class="mono">npm test -- Login</span></span><span class="det">exit 0</span></div>
          <div class="srow"><span class="ok">${i.check}</span><span class="lab">Thought for 2s</span></div>
          <div class="srow"><span class="lab" style="opacity:.7;padding-left:16px">Running <span class="mono">npm test -- Login</span>…</span></div>
          <div class="sheet-group">Earlier · 14:02 · 2 actions</div>
          <div class="srow"><span class="ok">${i.check}</span><span class="lab">Read <span class="mono">src/Login.tsx</span></span><span class="det">212 lines</span></div>
          <div class="srow"><span class="ok">${i.check}</span><span class="lab">Edited <span class="mono">src/Login.tsx</span></span><span class="det">2 changes</span></div>
        </div>
        <div class="sheet-foot"><button class="mini">${i.copy}<span>Copy steps</span></button></div>
      </div>`;

export function render(state = "done") {
  const working = state === "working";
  return `
<div class="panel">
  <div class="toolbar">
    <div class="brand">${SPARK}<b>Kairo</b></div>
    <div class="tb-actions">
      <span class="dot" title="Gateway connected"></span>
      <button class="iconbtn" title="New session">${i.plus}</button>
      <button class="iconbtn" title="Chats">${i.history}</button>
      <button class="iconbtn" title="Steps">${i.list}</button>
      <button class="iconbtn" title="Permissions &amp; settings">${i.settings}</button>
    </div>
  </div>

  <div class="contextbar">
    <span class="crumb">my-app</span><span class="sep">›</span>
    <span class="crumb fileref">src/Login.tsx</span>
    <button class="ctx-btn">${i.files}<span>Files &amp; diffs</span></button>
  </div>

  ${working ? liveStrip() : ""}

  <div class="scroll">
    <div class="thread">
      <div class="day">Today</div>

      <div class="turn me">
        <div class="bubble-me">
          <div class="atts"><span class="att">${i.files}<span>src/Login.tsx</span></span></div>
          <div class="bubble-text">the login form looks broken on narrow screens, can you fix it and check the tests pass</div>
        </div>
        <div class="foot"><span class="acts-row"><button class="mini" title="Copy">${i.copy}</button></span><span class="meta">14:02</span></div>
      </div>

      <div class="turn ai">
        <div class="who">${SPARK}<b>Kairo</b><span class="sep">·</span><span>Build</span><span class="sep">·</span><span>DeepSeek</span></div>
        ${working ? workingStages : ""}
        ${working ? "" : `
        <div class="body">
          <p>The form row never wraps, so on a narrow panel the inputs shrink past a usable width. Two changes fix it:</p>
          <div class="code">
            <div class="code-head"><span class="lang">tsx</span><button class="mini" title="Copy">${i.copy}<span>Copy</span></button></div>
            <pre><code>&lt;div className="form-row flex-wrap gap-3"&gt;
  &lt;Input className="min-w-0 flex-1" /&gt;
&lt;/div&gt;</code></pre>
          </div>
          <p>Then I re-ran the tests in <span class="ref">src/Login.test.tsx:42</span> — all green.</p>
        </div>`}
        ${working ? "" : doneWork("Worked for 12s", "5 steps")}
        <div class="foot">
          <span class="acts-row"><button class="mini" title="Copy answer">${i.copy}</button><button class="mini" title="Regenerate">${i.down}</button></span>
          <span class="meta">${working ? "now" : "14:04"}</span>
        </div>
      </div>

      ${working ? "" : `
      <div class="logline"><span class="ok">${i.check}</span><span>Allowed · edited <span class="mono">src/Login.tsx</span></span><span class="when">14:04</span></div>
      <div class="logline"><span class="ok">${i.check}</span><span>Ran <span class="mono">npm test -- Login</span> · exit 0</span><span class="when">14:04</span></div>

      <div class="turn ai">
        <div class="who">${SPARK}<b>Kairo</b><span class="sep">·</span><span>Build</span><span class="sep">·</span><span>DeepSeek</span></div>
        <div class="body"><p>All 6 tests pass. The row wraps now, so nothing squeezes below ~320px.</p></div>
        ${doneWork("Worked for 4s", "1 step")}
        <div class="foot"><span class="acts-row"><button class="mini" title="Copy answer">${i.copy}</button></span><span class="meta">14:05</span></div>
      </div>`}
    </div>
  </div>

  <div class="dock">
    <div class="dock-inner">
      ${state === "request" ? requestDock() : ""}
      ${state === "steps" ? stepsSheet() : ""}
      <div class="composer">
        <textarea rows="1" placeholder="Ask Kairo to plan, build, explain or debug…"></textarea>
        <div class="crow">
          <button class="iconbtn" title="Attach a file or image">${i.attach}</button>
          <button class="chipbtn on" title="Mode"><span class="k">Build</span>${i.chev}</button>
          <button class="chipbtn model" title="Model"><span class="lbl-long">DeepSeek</span>${i.chev}</button>
          <span style="flex:1"></span>
          <button class="iconbtn" title="Voice input">${i.mic}</button>
          ${working ? `<button class="send stop" title="Stop">${i.stop}</button>` : `<button class="send" title="Send (Enter)">${i.send}</button>`}
        </div>
      </div>
      <div class="hint"><span><kbd>Enter</kbd> to send</span><span>·</span><span><kbd>Shift</kbd>+<kbd>Enter</kbd> for a new line</span></div>
    </div>
  </div>
</div>`;
}
