import { DEFAULT_TEXT_SIZES, TextSizes, clampTextSize } from "../shared/protocol";
import * as vscode from "vscode";

/**
 * The static Kairo shell (chrome + empty views), matching the design reference. Everything inside
 * the views is rendered by the webview script (src/webview).
 */
export function kairoHtml(webview: vscode.Webview, extensionUri: vscode.Uri, textSizes: TextSizes = DEFAULT_TEXT_SIZES): string {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "main.js"));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "main.css"));
  const skinUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "skin.css"));
  const nonce = makeNonce();
  const back = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m15 18-6-6 6-6"/></svg>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: https:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link href="${styleUri}" rel="stylesheet" />
<link href="${skinUri}" rel="stylesheet" />
<title>Kairo</title>
</head>
<body class="kairo" data-text-size="${clampTextSize(textSizes.text)}" data-notes-size="${clampTextSize(textSizes.notes)}">
<div class="stage">
  <main class="window" aria-label="Kairo AI coding agent">
    <header class="titlebar">
      <div class="brand"><div class="brandmark">${SPARK}</div><div class="brandline"><span class="brandname">KAIRO</span><span class="brandmeta">AI CODING AGENT</span></div></div>
      <div class="titleactions">
        <span class="health-dot" id="healthDot" title="Gateway status"></span>
        <button class="iconbtn" id="newSessionBtn" title="New session" aria-label="New session"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></button>
        <button class="iconbtn" id="historyBtn" title="Chats" aria-label="Chats"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 12a9 9 0 1 0 2.6-6.3L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg></button>
        <button class="iconbtn" id="settingsBtn" title="Permissions & settings" aria-label="Settings"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z"/><path d="m19.4 15 .1.1a1.8 1.8 0 0 1-2.5 2.5l-.1-.1a1.8 1.8 0 0 0-3 .8v.2a1.8 1.8 0 0 1-3.6 0v-.2a1.8 1.8 0 0 0-3-.8l-.1.1a1.8 1.8 0 0 1-2.5-2.5l.1-.1a1.8 1.8 0 0 0-.8-3h-.2a1.8 1.8 0 0 1 0-3.6h.2a1.8 1.8 0 0 0 .8-3l-.1-.1a1.8 1.8 0 0 1 2.5-2.5l.1.1a1.8 1.8 0 0 0 3-.8v-.2a1.8 1.8 0 0 1 3.6 0v.2a1.8 1.8 0 0 0 3 .8l.1-.1a1.8 1.8 0 0 1 2.5 2.5l-.1.1a1.8 1.8 0 0 0 .8 3h.2a1.8 1.8 0 0 1 0 3.6h-.2a1.8 1.8 0 0 0-.8 3Z" opacity=".65"/></svg></button>
        <div class="morewrap"><button class="iconbtn" id="moreBtn" title="More options" aria-label="More options" aria-expanded="false"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg></button>
          <div class="dropdown moremenu" id="moreMenu">
            <button class="menuitem" data-more="newChat">New session</button>
            <button class="menuitem" data-more="history">Chats</button>
            <button class="menuitem" data-more="files">Files &amp; diffs</button>
            <button class="menuitem" data-more="usage">Token usage</button>
            <button class="menuitem" data-more="map">Workspace map</button>
            <button class="menuitem" data-more="settingsJson">Open settings.json</button>
          </div>
        </div>
      </div>
    </header>
    <div class="workspacebar"><div class="crumbs"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5v-9Z"/><path d="m3.5 7.8 8.5 4.4 8.5-4.4M12 12.2V21"/></svg><span class="crumb-main" id="rootName">workspace</span><span class="branch" id="branchName" hidden></span></div><button class="filetrigger" id="filesBtn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 4h14v16H5zM8 8h8M8 12h5"/></svg><span id="fileCountLabel">Files &amp; diffs</span></button></div>
    <div class="content">
      <section class="view active" id="chatView" aria-label="Chat conversation">
        <div class="taskhead" id="taskHead" hidden></div>
        <div class="conversation" id="conversation"></div>
        <div class="composer-wrap" id="composerWrap">
          <div class="others-banner" id="othersBanner" hidden></div>
          <div class="queue-box" id="queueBox" hidden></div>
          <div class="attach-row" id="attachRow" hidden></div>
          <div id="chatgptControls" hidden style="display:none;gap:6px;flex-wrap:wrap;padding:6px 0;align-items:center"><button class="btn small" id="chatgptStatusBtn" title="ChatGPT connected — show or hide the connection buttons" hidden>ChatGPT ✓</button><button class="btn small" id="chatgptProfileBtn" title="One-time Chrome profile setup (also: Kairo: Connect ChatGPT Chrome profile)">Chrome profile</button><button class="btn small" id="chatgptConnectBtn" title="Connect or reopen this chat's ChatGPT conversation">Connect / refresh ChatGPT</button><button class="btn small" id="chatgptFreshBtn" title="Link this Kairo chat to a new ChatGPT conversation" hidden>Start fresh</button><button class="btn small" id="chatgptStopBtn" title="Stop this connection attempt" hidden>Stop</button></div>
          <div class="dock-requests" id="dockRequests"></div>
          <div class="composer"><textarea id="promptInput" placeholder="Ask Kairo to plan, build, explain or debug…" aria-label="Message Kairo" title="Enter to send · Shift + Enter for a new line"></textarea><div class="composerbottom"><div class="composercontrols"><button class="iconbtn" id="attachBtn" aria-label="Attach" title="Attach a file or image"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="m9 12.5 6.7-6.7a3 3 0 0 1 4.2 4.2l-8.5 8.5a5 5 0 0 1-7.1-7.1l8.5-8.5"/></svg></button><button class="iconbtn" id="contextBtn" aria-label="Attach editor context" title="Attach the active editor file or selection"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4 5h16v14H4zM8 9h8M8 13h5"/></svg></button><div class="modes"><button class="modebtn" id="buildMode"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m8 5-6 7 6 7M16 5l6 7-6 7M14 3l-4 18"/></svg>Build</button><button class="modebtn active" id="planMode"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>Plan</button><button class="modebtn" id="teachMode"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6c2.6-1.6 6.2-1.6 10 .6 3.8-2.2 7.4-2.2 10-.6v13c-2.6-1.6-6.2-1.6-10 .6-3.8-2.2-7.4-2.2-10-.6Z"/><path d="M12 6.6v13"/></svg>Teach</button></div><div class="modelwrap"><button class="modelbtn" id="modelButton" aria-expanded="false"><span class="modeldot"></span><span id="currentModel">OPTUS</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button><div class="dropdown" id="modelDropdown"><div class="drop-label">Default model</div><div id="modelOptions"></div></div></div><button class="iconbtn" id="shellBtn" title="Terminal & permissions" aria-label="Terminal permissions"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m4 6 6 6-6 6M12 18h8"/></svg></button></div><div class="composerend"><button class="iconbtn micbtn" id="micBtn" type="button" aria-label="Voice input" title="Voice input: tap to speak, tap again to finish (offline, English)"><svg class="mic-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg><svg class="micstop-icon" viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg><span class="mic-spin" aria-hidden="true"></span></button><button class="sendbtn stoponlybtn" id="stopButton" title="Stop now" aria-label="Stop now" style="display:none"><svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/></svg></button><button class="sendbtn" id="sendButton" title="Send message" aria-label="Send message"><svg class="send-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 14-7-5 14-2-6-7-1Z"/><path d="m12 13 7-8"/></svg><svg class="stop-icon" viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/></svg></button></div></div></div>
          <div class="drop-overlay" id="dropOverlay" hidden><span>Drop files to attach</span></div>
        </div>
      </section>

      <section class="view" id="stageView" aria-label="Finalize and assign plan stages">
        <div class="viewhead"><button class="backbtn" data-back="chatView" aria-label="Back to chat">${back}</button><span class="viewtitle">Finalize plan · assign models</span><span class="viewmeta">STEP 2 OF 2</span></div>
        <div class="viewbody" id="stageBody"></div>
        <div class="viewfooter"><small id="stageFooter">No stages yet</small><button class="btn primary" id="approvePlanBtn" disabled>Approve Plan&nbsp; →</button></div>
      </section>

      <section class="view" id="executionView" aria-label="Plan execution progress">
        <div class="viewhead"><button class="backbtn" data-back="chatView" aria-label="Back to chat">${back}</button><span class="viewtitle">Plan execution</span><span class="viewmeta" id="execHeaderState">READY</span></div>
        <div class="viewbody" id="executionBody"></div>
        <div class="viewfooter"><small id="execFooterText">Waiting to start</small><div class="exec-controls"><button class="btn" id="execChatBtn">Back to chat</button><button class="btn danger" id="cancelExecBtn">Stop</button></div></div>
      </section>

      <section class="view" id="settingsView" aria-label="Permissions">
        <div class="viewhead"><button class="backbtn" data-back="chatView" aria-label="Back to chat">${back}</button><span class="viewtitle">Auto Shell &amp; permissions</span><span class="viewmeta">USER SETTINGS</span></div>
        <div class="settingsbody" id="settingsBody"></div>
        <div class="viewfooter"><small>Saved to your VS Code user settings</small><button class="btn primary" data-back="chatView">Done</button></div>
      </section>

      <section class="view" id="filesView" aria-label="Changed files">
        <div class="viewhead"><button class="backbtn" data-back="chatView" aria-label="Back to chat">${back}</button><span class="viewtitle">Changed files</span><span class="viewmeta" id="filesMeta">0 FILES</span></div>
        <div class="filesbody" id="filesBody"></div>
        <div class="viewfooter"><small>Kairo's edits, your saves and command output</small><button class="btn" data-back="chatView">Back to chat</button></div>
      </section>

      <section class="view" id="diffView" aria-label="File diff">
        <div class="viewhead"><button class="backbtn" data-back="filesView" aria-label="Back to files">${back}</button><span class="viewtitle">File diff</span><span class="viewmeta">SIDE BY SIDE</span></div>
        <div class="diffbody" id="diffBody"></div>
        <div class="viewfooter"><small>Original vs. changed</small><button class="btn" data-back="filesView">Back to files</button></div>
      </section>

      <section class="view" id="usageView" aria-label="Token usage">
        <div class="viewhead"><button class="backbtn" data-back="chatView" aria-label="Back to chat">${back}</button><span class="viewtitle">Token usage</span><span class="viewmeta">THIS CHAT</span></div>
        <div class="viewbody" id="usageBody"></div>
        <div class="viewfooter"><small>Saved with this chat</small><button class="btn" data-back="chatView">Back to chat</button></div>
      </section>

      <section class="view" id="historyView" aria-label="Chats">
        <div class="viewhead"><button class="backbtn" data-back="chatView" aria-label="Back to chat">${back}</button><span class="viewtitle">Chats</span><span class="viewmeta" id="historyMeta">0 CHATS</span></div>
        <div class="filesbody" id="historyBody"></div>
        <div class="viewfooter"><small>Saved in this workspace</small><button class="btn primary" id="historyNewBtn">New chat</button></div>
      </section>
      <div class="toast" id="toast" role="status" aria-live="polite"></div>
    </div>
  </main>
</div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

export const SPARK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.8 14.2 9.8 21.2 12l-7 2.2-2.2 7-2.2-7L2.8 12l7-2.2L12 2.8Z"/><path d="m18.5 3 .7 2.2 2.2.7-2.2.7-.7 2.2-.7-2.2-2.2-.7 2.2-.7.7-2.2Z" opacity=".72"/></svg>`;

function makeNonce() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}
