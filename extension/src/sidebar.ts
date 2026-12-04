import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import { GatewayClient } from "./gateway";
import { AgentLoop } from "./loop";
import { ChatStore } from "./chatStore";
import { Attachment, FromWebview, GatewayMode, GatewayModel, ToWebview, UiHistEntry } from "./types";

export class StudioSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "studioIndexCoder.sidebar";

  private view?: vscode.WebviewView;
  private gateway: GatewayClient;
  private loop: AgentLoop;
  private model: GatewayModel;
  private mode: GatewayMode = "plan";
  private pollTimer?: ReturnType<typeof setInterval>;
  private disposables: vscode.Disposable[] = [];
  private shellPolicyChanging = false;
  private chats: ChatStore;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly globalState: vscode.Memento,
    private readonly workspaceState: vscode.Memento = globalState
  ) {
    this.chats = new ChatStore(this.workspaceState);
    const current = this.chats.current();
    const cfg = vscode.workspace.getConfiguration("studioIndexCoder");
    const url = cfg.get<string>("gatewayUrl", "http://localhost:4000");
    this.model = cfg.get<GatewayModel>("model", "SONNET");
    this.gateway = new GatewayClient(url);
    this.loop = new AgentLoop(
      this.gateway,
      (m) => this.post(m),
      () => this.mode,
      () => vscode.workspace.workspaceFolders?.[0]?.name ?? "workspace",
      () => vscode.workspace.getConfiguration("studioIndexCoder").get<string>("systemPrompt", ""),
      // Only a user-level explicit opt-in is accepted: a workspace cannot enable it.
      () => vscode.workspace.getConfiguration("studioIndexCoder").inspect<boolean>("autoApproveShellCommands")?.globalValue === true,
      () => vscode.workspace.getConfiguration("studioIndexCoder").inspect<"groq" | "openrouter" | "cloudflare">("visionProvider")?.globalValue || "groq",
      // User-level only, like auto shell: a cloned workspace cannot switch off plan approval.
      () => autoPlansEnabled()
    );
    this.loop.restoreConversation(current.messages, current.imageRefs || []);
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(
      (msg: FromWebview) => this.onMessage(msg),
      null,
      this.disposables
    );

    webviewView.onDidDispose(() => {
      this.view = undefined;
    });

    void this.refreshStatus();
    this.pollTimer = setInterval(() => void this.refreshStatus(), 5000);

    this.postInit();
  }

  private postInit() {
    this.post({
      type: "init",
      mode: this.mode,
      model: this.model,
      gatewayUrl: this.gateway.url,
      hasWorkspace: !!vscode.workspace.workspaceFolders?.length,
      rootName: vscode.workspace.workspaceFolders?.[0]?.name ?? "",
    });
  }

  dispose() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.loop.stop();
    for (const d of this.disposables) d.dispose();
  }

  private saveChats() {
    void this.chats.save().catch((err: any) => {
      void vscode.window.showErrorMessage(`Could not save chat history: ${err?.message || err}`);
    });
  }

  private legacyHistory(): UiHistEntry[] {
    const old = this.globalState.get<UiHistEntry[]>("studioIndexCoder.history", []);
    return Array.isArray(old) ? old : [];
  }

  private sendChatState() {
    const current = this.chats.current();
    this.post({ type: "chatLoaded", id: current.id, entries: current.entries });
    this.post({ type: "chatList", chats: this.chats.list(), activeId: current.id, legacyAvailable: this.legacyHistory().length > 0 });
  }

  newChat() {
    if (this.loop.hasPausedStage) { void vscode.window.showWarningMessage("Decide whether to resume or discuss the paused plan before starting a new chat. Switching would lose its session-only undo checkpoint."); return; }
    if (this.loop.isBusy) { void vscode.window.showWarningMessage("Stop the current operation before starting a new chat."); return; }
    this.loop.clear();
    this.chats.create();
    this.loop.restoreConversation([], []);
    this.sendChatState(); this.saveChats();
  }

  stopGeneration() {
    this.loop.stop();
  }

  async attachActiveFile() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage("No active editor to attach.");
      return;
    }
    const doc = editor.document;
    const sel = editor.selection;
    const hasSel = !sel.isEmpty;
    let content: string;
    let name: string;
    if (hasSel) {
      content = doc.getText(sel);
      const line = sel.start.line + 1;
      name = `${doc.fileName.split(/[\\/]/).pop()}:${line}`;
    } else {
      content = doc.getText();
      name = doc.fileName.split(/[\\/]/).pop() || doc.fileName;
    }
    if (Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024) {
      void vscode.window.showWarningMessage("Attachment is too large (max 2MB). No partial file was attached.");
      return;
    }
    const rel = vscode.workspace.asRelativePath(doc.uri, false);
    this.post({
      type: "attachedFile",
      name,
      path: rel,
      preview: content,
      selection: hasSel,
    });
  }

  private async attachDroppedPath(filePath: string) {
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) return;
      if (stat.size > 5 * 1024 * 1024) {
        void vscode.window.showWarningMessage("Dropped file is too large (max 5MB for images). ");
        return;
      }
      const buf = await fs.readFile(filePath);
      const imageMime = buf.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "image/png"
        : buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? "image/jpeg"
        : buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP" ? "image/webp"
        : /^GIF8[79]a$/.test(buf.subarray(0, 6).toString()) ? "image/gif" : null;
      if (imageMime) {
        this.post({ type: "attachedFile", name: path.basename(filePath), preview: `data:${imageMime};base64,${buf.toString("base64")}`, selection: false, kind: "image" });
        return;
      }
      if (stat.size > 2 * 1024 * 1024) { void vscode.window.showWarningMessage("Text file is too large (max 2MB)."); return; }
      // Skip obvious binaries
      if (buf.subarray(0, 1024).includes(0)) {
        void vscode.window.showWarningMessage("Only text files can be attached.");
        return;
      }
      let content: string;
      try { content = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
      catch { void vscode.window.showWarningMessage("Only valid UTF-8 text files can be attached."); return; }
      const name = path.basename(filePath);
      let rel = name;
      try {
        rel = vscode.workspace.asRelativePath(vscode.Uri.file(filePath), false);
      } catch {
        /* outside workspace — keep basename */
      }
      this.post({ type: "attachedFile", name, path: rel, preview: content, selection: false });
    } catch (e: any) {
      void vscode.window.showWarningMessage(`Could not attach file: ${e?.message ?? e}`);
    }
  }

  private async refreshStatus() {
    const autoShell = vscode.workspace.getConfiguration("studioIndexCoder").inspect<boolean>("autoApproveShellCommands")?.globalValue === true;
    this.post({ type: "shellPolicy", enabled: autoShell });
    this.post({ type: "planPolicy", enabled: autoPlansEnabled() });
    const ok = await this.gateway.health();
    this.post({ type: "health", ok });
    if (ok) {
      const state = await this.gateway.getState();
      if (state?.mode && state.mode !== this.mode) {
        this.mode = state.mode;
      }
      if (state?.mode) {
        this.post({ type: "state", mode: this.mode });
      }
    }
  }

  private post(msg: ToWebview) {
    if (msg.type === "chatEnd") {
      const snapshot = this.loop.conversationSnapshot();
      this.chats.setConversation(this.chats.current().id, snapshot.messages, snapshot.imageRefs);
      this.saveChats();
    }
    this.view?.webview.postMessage(msg);
  }

  private async onMessage(msg: FromWebview) {
    switch (msg.type) {
      case "ready": {
        const state = await this.gateway.getState();
        if (state?.mode) this.mode = state.mode;
        this.postInit();
        this.sendChatState();
        if (this.loop.plan) this.post({ type: "planReady", plan: this.loop.plan });
        else this.post({ type: "planCleared" });
        void this.refreshStatus();
        break;
      }
      case "send": {
        if (this.loop.awaitingPlanDecision) { this.post({ type: "chatEnd", error: "Please answer the plan question first." }); return; }
        this.model = msg.model;
        const attachments = [...(msg.attachments || [])];
        if (!vscode.workspace.workspaceFolders?.length) {
          this.post({ type: "chatEnd", error: "Open a workspace folder first." });
          return;
        }
        void this.loop.send(msg.text, attachments, msg.model);
        break;
      }
      case "stop":
        this.loop.stop();
        break;
      case "clear":
        this.newChat();
        break;
      case "listChats":
        this.post({ type: "chatList", chats: this.chats.list(), activeId: this.chats.current().id, legacyAvailable: this.legacyHistory().length > 0 });
        break;
      case "openChat": {
        if (this.loop.hasPausedStage) { void vscode.window.showWarningMessage("Decide whether to resume or discuss the paused plan before switching chats; its undo checkpoint is session-only."); break; }
        if (this.loop.isBusy) { void vscode.window.showWarningMessage("Stop the current operation before switching chats."); break; }
        const selected = this.chats.select(msg.id);
        if (!selected) { void vscode.window.showErrorMessage("That chat could not be found."); break; }
        this.loop.restoreConversation(selected.messages, selected.imageRefs || []);
        this.sendChatState(); this.saveChats();
        break;
      }
      case "importLegacy": {
        if (this.loop.hasPausedStage) { void vscode.window.showWarningMessage("Decide what to do with the paused plan before importing history."); break; }
        if (this.loop.isBusy) { void vscode.window.showWarningMessage("Stop the current operation before importing history."); break; }
        const entries = this.legacyHistory(); if (!entries.length) break;
        const answer = await vscode.window.showWarningMessage("Import the old single transcript? It may come from a different workspace. Only visible user and assistant text can be restored; attachments, tool context and pending plans cannot.", { modal: true }, "Import transcript");
        if (answer !== "Import transcript") break;
        const c = this.chats.create();
        this.chats.setEntries(c.id, entries);
        const messages = entries.flatMap(e => e.kind === "user" || e.kind === "assistant" ? [{ role: e.kind as "user" | "assistant", content: e.text }] : []);
        this.chats.setConversation(c.id, messages, []);
        this.loop.restoreConversation(messages, []);
        await this.globalState.update("studioIndexCoder.history", undefined);
        this.sendChatState(); this.saveChats();
        break;
      }
      case "deleteChat": {
        if (this.loop.hasPausedStage) { void vscode.window.showWarningMessage("Decide what to do with the paused plan before deleting a chat."); break; }
        if (this.loop.isBusy) { void vscode.window.showWarningMessage("Stop the current operation before deleting a chat."); break; }
        const selected = this.chats.list().find(c => c.id === msg.id);
        if (!selected) break;
        const answer = await vscode.window.showWarningMessage(`Delete chat “${selected.title}”? This cannot be undone.`, { modal: true }, "Delete chat");
        if (answer !== "Delete chat") break;
        const active = this.chats.current().id === msg.id;
        this.chats.delete(msg.id);
        if (active) this.loop.restoreConversation([], []);
        this.sendChatState(); this.saveChats();
        break;
      }
      case "setModel":
        this.model = msg.model;
        await vscode.workspace
          .getConfiguration("studioIndexCoder")
          .update("model", msg.model, vscode.ConfigurationTarget.Global);
        break;
      case "setMode": {
        this.mode = msg.mode;
        this.post({ type: "state", mode: this.mode });
        const ok = await this.gateway.setMode(msg.mode);
        if (!ok) void vscode.window.showWarningMessage("Failed to sync mode with gateway.");
        break;
      }
      case "approve":
        this.loop.approve(msg.callId, msg.approved);
        break;
      case "answer":
        this.loop.answer(msg.callId, msg.answer);
        break;
      case "attachActiveFile":
        void this.attachActiveFile();
        break;
      case "attachDropped":
        void this.attachDroppedPath(msg.path);
        break;
      case "attachImage": {
        const chosen = await vscode.window.showOpenDialog({ canSelectMany: true, filters: { Images: ["png", "jpg", "jpeg", "webp", "gif"] }, openLabel: "Attach image" });
        if (chosen) for (const uri of chosen) await this.attachDroppedPath(uri.fsPath);
        break;
      }
      case "planDecision":
        this.loop.decidePlan(msg.callId, msg.approved, msg.feedback);
        break;
      case "toggleAutoPlans": {
        try {
          await vscode.workspace.getConfiguration("studioIndexCoder").update("autoApprovePlans", !autoPlansEnabled(), vscode.ConfigurationTarget.Global);
        } catch (err: any) {
          void vscode.window.showErrorMessage(`Could not change plan approval: ${err?.message || String(err)}`);
        }
        this.post({ type: "planPolicy", enabled: autoPlansEnabled() });
        break;
      }
      case "toggleAutoShell": {
        if (this.shellPolicyChanging) break;
        this.shellPolicyChanging = true;
        try {
          const config = vscode.workspace.getConfiguration("studioIndexCoder");
          const enabled = config.inspect<boolean>("autoApproveShellCommands")?.globalValue === true;
          if (!enabled) {
            const choice = await vscode.window.showWarningMessage(
              "Enable automatic shell commands? AI commands can run code, delete files, access secrets or the network, and bypass file restrictions. Only use in a trusted workspace. Plan mode and final review remain read-only; use Build mode or an approved plan to run commands.",
              { modal: true }, "Enable Auto Shell"
            );
            if (choice !== "Enable Auto Shell") break;
          }
          await config.update("autoApproveShellCommands", !enabled, vscode.ConfigurationTarget.Global);
          const actual = vscode.workspace.getConfiguration("studioIndexCoder").inspect<boolean>("autoApproveShellCommands")?.globalValue === true;
          if (actual !== !enabled) throw new Error("VS Code did not save the requested user setting.");
          if (actual && !vscode.workspace.isTrusted) {
            void vscode.window.showWarningMessage("Auto shell is ON, but commands remain blocked until you trust this workspace. Plan mode is always read-only.");
          }
        } catch (err: any) {
          void vscode.window.showErrorMessage(`Could not change Auto Shell: ${err?.message || String(err)}`);
        } finally {
          this.shellPolicyChanging = false;
          const actual = vscode.workspace.getConfiguration("studioIndexCoder").inspect<boolean>("autoApproveShellCommands")?.globalValue === true;
          this.post({ type: "shellPolicy", enabled: actual });
        }
        break;
      }
      case "persistHistory":
        this.chats.setEntries(msg.id, msg.entries);
        this.saveChats();
        break;
      case "discussPlan": {
        const result = await this.loop.discussPlan(msg.keepChanges === true);
        if (result.ok) { const snapshot = this.loop.conversationSnapshot(); this.chats.setConversation(this.chats.current().id, snapshot.messages, snapshot.imageRefs); this.saveChats(); }
        this.post({ type: "discussPlanResult", ...result });
        break;
      }
      case "finalizePlan":
        this.model = msg.model;
        void this.loop.finalizePlan(msg.model);
        break;
      case "executePlan":
        this.model = msg.model;
        void this.loop.executePlan(msg.model);
        break;
    }
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "main.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "style.css"));
    const nonce = getNonce();

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource}; img-src ${webview.cspSource} data: https: http: blob:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Studio Index Coder</title>
</head>
<body>
  <div id="app">
    <header id="header">
      <div class="header-row">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path d="M8 1.5 9.6 5.4 13.5 7 9.6 8.6 8 12.5 6.4 8.6 2.5 7l3.9-1.6L8 1.5Z" fill="#fff" opacity="0.95"/>
              <circle cx="12.5" cy="12.5" r="1.6" fill="#fff" opacity="0.75"/>
            </svg>
          </div>
          <div class="brand-text">
            <div class="brand-title">Studio Index Coder</div>
            <div class="brand-sub">
              <span id="status-dot" class="dot off" title="Gateway status"></span>
              <span id="status-text" class="status-text">Connecting…</span>
            </div>
          </div>
        </div>
        <div class="header-actions">
          <button id="btn-history" title="Chat history" class="icon-btn" aria-label="Chat history">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5v-3m0 3h3M2.7 4.4a5.8 5.8 0 1 1-.4 6.5"/><path d="M8 4.8V8l2.4 1.4"/></svg>
          </button>
          <button id="btn-attach" title="Attach open file" class="icon-btn" aria-label="Attach open file">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M13.5 7.5 8.2 12.8a3.2 3.2 0 0 1-4.5-4.5L9.6 3.2a2.1 2.1 0 1 1 3 3l-5.8 5.8a1 1 0 0 1-1.4-1.4l5.3-5.3"/>
            </svg>
          </button>
          <button id="btn-image" title="Attach image (sent to configured vision provider)" class="icon-btn" aria-label="Attach image">🖼</button>
          <button id="btn-clear" title="New chat" class="icon-btn" aria-label="New chat">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
              <path d="M8 3v10M3 8h10"/>
            </svg>
          </button>
        </div>
      </div>
    </header>

    <section id="history-panel" class="history-panel" hidden aria-label="Chat history">
      <div class="history-heading"><div><strong>Conversations</strong><span>Saved for this workspace</span></div><button id="btn-history-close" class="icon-btn" aria-label="Close history">×</button></div>
      <div id="history-list" class="history-list"></div>
    </section>
    <main id="chat" class="chat"></main>
    <button id="jump-bottom" class="jump-bottom" title="Scroll to latest" aria-label="Scroll to latest" hidden>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M8 3v9M4.5 8.5 8 12l3.5-3.5"/>
      </svg>
    </button>

    <footer id="composer" class="composer">
      <div class="composer-inner">
        <div id="attachments" class="attachments" hidden></div>
        <textarea id="input" rows="1" placeholder="Message Studio Index Coder…"></textarea>
        <div class="composer-bar">
          <div class="composer-selects">
            <select id="model-select" title="Model">
              <option value="SONNET">SONNET</option>
              <option value="OPUS">OPUS</option>
              <option value="HAIKU">HAIKU</option>
            </select>
            <select id="mode-select" title="Mode">
              <option value="plan">Plan</option>
              <option value="build">Build</option>
            </select>
            <button id="btn-auto-plans" class="plan-btn" type="button" title="Plans that edit files wait for your approval. Click to auto-approve.">Plans: ask</button>
            <button id="btn-auto-shell" class="plan-btn" type="button" title="Toggle automatic shell commands (off by default)">Auto shell OFF</button>
            <span id="hint" class="hint"></span>
          </div>
          <button id="btn-send" class="send-btn" title="Enter a message to send" aria-label="Send" disabled>
            <svg id="send-icon" width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d="M2.2 2.4 14 8 2.2 13.6 3.4 8.9 9.5 8 3.4 7.1 2.2 2.4Z"/>
            </svg>
            <svg id="stop-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" hidden>
              <rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>
            </svg>
          </button>
        </div>
      </div>
      <div id="drop-overlay" class="drop-overlay" hidden>
        <span>Drop files to attach</span>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function autoPlansEnabled(): boolean {
  return vscode.workspace.getConfiguration("studioIndexCoder").inspect<boolean>("autoApprovePlans")?.globalValue === true;
}

function getNonce() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}
