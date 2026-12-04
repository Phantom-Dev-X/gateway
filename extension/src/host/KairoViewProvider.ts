import * as vscode from "vscode";
import { execFile } from "child_process";
import { GatewayClient } from "../gateway/client";
import { AgentLoop } from "../agent/loop";
import { ChatStore } from "./chatStore";
import * as config from "./config";
import { kairoHtml } from "./webviewHtml";
import { activeEditorAttachment, fileAttachment } from "./attachments";
import { resolveWorkspacePath } from "./paths";
import type { FromWebview, GatewayMode, PermissionKey, ToWebview } from "../shared/protocol";
import { GatewayModel, isGatewayModel } from "../shared/models";

/** Confirmation shown before a permission is switched to the less safe value. */
const RISKY_SWITCH: Partial<Record<PermissionKey, { when: boolean; message: string; confirm: string }>> = {
  autoTerminal: {
    when: true,
    confirm: "Allow terminal commands",
    message: "Let Kairo run terminal commands without asking? Commands can run code, delete files, read secrets and use the network. Risky commands still ask while “Always confirm destructive actions” is on. Plan mode stays read-only.",
  },
  confirmDestructive: {
    when: false,
    confirm: "Turn off confirmation",
    message: "Stop confirming destructive commands? With terminal auto-approve on, recursive deletes, git reset --hard or force pushes could then run without asking.",
  },
};

/**
 * The Kairo sidebar: owns the webview, the agent loop and the saved chats, and routes messages
 * between them. Feature logic lives in agent/, tools/ and the webview; this class only wires.
 */
export class KairoViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "kairo.chat";

  private view?: vscode.WebviewView;
  private gateway: GatewayClient;
  private loop: AgentLoop;
  private chats: ChatStore;
  private model: GatewayModel;
  private mode: GatewayMode = "plan";
  private pollTimer?: ReturnType<typeof setInterval>;
  private disposables: vscode.Disposable[] = [];
  private permissionChanging = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly globalState: vscode.Memento,
    private readonly workspaceState: vscode.Memento = globalState
  ) {
    this.chats = new ChatStore(this.workspaceState);
    this.model = config.defaultModel();
    this.gateway = new GatewayClient(config.gatewayUrl());
    this.loop = new AgentLoop({
      gateway: this.gateway,
      post: (m) => this.post(m),
      getMode: () => this.mode,
      getRootName: () => vscode.workspace.workspaceFolders?.[0]?.name ?? "workspace",
      getExtraPrompt: config.customInstructions,
      getPermissions: config.permissions,
      getVisionProvider: config.visionProvider,
    });
    const current = this.chats.current();
    this.loop.restoreConversation(current.messages, current.imageRefs || []);
    this.disposables.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(config.SECTION)) this.post({ type: "permissions", permissions: config.permissions() });
    }));
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")] };
    webviewView.webview.html = kairoHtml(webviewView.webview, this.extensionUri);
    webviewView.webview.onDidReceiveMessage((msg: FromWebview) => this.onMessage(msg), null, this.disposables);
    webviewView.onDidDispose(() => { this.view = undefined; if (this.pollTimer) clearInterval(this.pollTimer); });
    void this.refreshStatus();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => void this.refreshStatus(), 5000);
  }

  dispose() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.loop.stop();
    for (const d of this.disposables) d.dispose();
  }

  /* ---------------- commands ---------------- */

  newChat() {
    if (this.loop.hasPausedStage) { void vscode.window.showWarningMessage("Resume or discuss the paused plan before starting a new session — switching would lose its undo checkpoint."); return; }
    if (this.loop.isBusy) { void vscode.window.showWarningMessage("Stop the current task before starting a new session."); return; }
    this.loop.clear();
    this.chats.create();
    this.loop.restoreConversation([], []);
    this.sendChatState();
    this.saveChats();
  }

  stopGeneration() { this.loop.stop(); }

  attachActiveFile() {
    const res = activeEditorAttachment();
    if ("error" in res) void vscode.window.showWarningMessage(res.error);
    else this.post(res);
  }


  /* ---------------- plumbing ---------------- */

  private postInit() {
    this.post({
      type: "init",
      mode: this.mode,
      model: this.model,
      gatewayUrl: this.gateway.url,
      hasWorkspace: !!vscode.workspace.workspaceFolders?.length,
      rootName: vscode.workspace.workspaceFolders?.[0]?.name ?? "",
      permissions: config.permissions(),
    });
    void this.currentBranch().then((branch) => this.post({ type: "branch", branch }));
  }

  private currentBranch(): Promise<string | undefined> {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!cwd) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 3000, windowsHide: true }, (err, stdout) => resolve(err ? undefined : String(stdout).trim() || undefined));
    });
  }

  private saveChats() {
    void this.chats.save().catch((err: any) => void vscode.window.showErrorMessage(`Could not save chat history: ${err?.message || err}`));
  }

  private sendChatState() {
    const current = this.chats.current();
    this.post({ type: "chatLoaded", id: current.id, entries: current.entries });
    this.post({ type: "chatList", chats: this.chats.list(), activeId: current.id });
  }

  private async refreshStatus() {
    const ok = await this.gateway.health();
    this.post({ type: "health", ok });
    if (!ok) return;
    const state = await this.gateway.getState();
    if (state?.mode && state.mode !== this.mode) { this.mode = state.mode; this.post({ type: "state", mode: this.mode }); }
  }

  /** Every host → webview message goes through here; a finished turn also saves the conversation. */
  post(msg: ToWebview) {
    if (msg.type === "chatEnd") {
      const snapshot = this.loop.conversationSnapshot();
      this.chats.setConversation(this.chats.current().id, snapshot.messages, snapshot.imageRefs);
      this.saveChats();
    }
    void this.view?.webview.postMessage(msg);
  }

  /** Switch a permission; turning on something risky asks first. Posts the real saved state back. */
  private async changePermission(key: PermissionKey, value: boolean) {
    if (this.permissionChanging) return;
    this.permissionChanging = true;
    try {
      const risky = RISKY_SWITCH[key];
      if (risky && risky.when === value && config.permissions()[key] !== value) {
        const choice = await vscode.window.showWarningMessage(risky.message, { modal: true }, risky.confirm);
        if (choice !== risky.confirm) return;
      }
      await config.setPermission(key, value);
      const saved = config.permissions();
      if (saved[key] !== value) throw new Error("VS Code did not save the setting.");
      if (key === "autoTerminal" && value && !vscode.workspace.isTrusted) void vscode.window.showWarningMessage("Terminal auto-approve is on, but commands stay blocked until you trust this workspace.");
      this.post({ type: "toast", text: "Preference saved" });
    } catch (err: any) {
      void vscode.window.showErrorMessage(`Could not change the setting: ${err?.message || String(err)}`);
    } finally {
      this.permissionChanging = false;
      this.post({ type: "permissions", permissions: config.permissions() });
    }
  }

  async onMessage(msg: FromWebview) {
    switch (msg.type) {
      case "ready": {
        const state = await this.gateway.getState();
        if (state?.mode) this.mode = state.mode;
        this.postInit();
        this.sendChatState();
        this.post({ type: "planCleared" });
        void this.refreshStatus();
        break;
      }
      case "send": {
        if (this.loop.awaitingPlanDecision) { this.post({ type: "chatEnd", error: "Please answer the plan question first (Finalize, Approve, or keep discussing)." }); return; }
        if (!vscode.workspace.workspaceFolders?.length) { this.post({ type: "chatEnd", error: "Open a workspace folder first." }); return; }
        if (isGatewayModel(msg.model)) this.model = msg.model;
        void this.loop.send(String(msg.text ?? ""), [...(msg.attachments || [])], this.model);
        break;
      }
      case "stop": this.loop.stop(); break;
      case "newChat": this.newChat(); break;
      case "listChats": this.post({ type: "chatList", chats: this.chats.list(), activeId: this.chats.current().id }); break;
      case "openChat": {
        if (this.loop.hasPausedStage) { void vscode.window.showWarningMessage("Resume or discuss the paused plan before switching tasks; its undo checkpoint lives only in this session."); break; }
        if (this.loop.isBusy) { void vscode.window.showWarningMessage("Stop the current task before switching."); break; }
        const selected = this.chats.select(msg.id);
        if (!selected) { void vscode.window.showErrorMessage("That task could not be found."); break; }
        this.loop.restoreConversation(selected.messages, selected.imageRefs || []);
        this.sendChatState();
        this.saveChats();
        break;
      }
      case "deleteChat": {
        if (this.loop.isBusy || this.loop.hasPausedStage) { void vscode.window.showWarningMessage("Finish or stop the current task before deleting history."); break; }
        const selected = this.chats.list().find((c) => c.id === msg.id);
        if (!selected) break;
        const answer = await vscode.window.showWarningMessage(`Delete “${selected.title}”? This cannot be undone.`, { modal: true }, "Delete");
        if (answer !== "Delete") break;
        const active = this.chats.current().id === msg.id;
        this.chats.delete(msg.id);
        if (active) this.loop.restoreConversation([], []);
        this.sendChatState();
        this.saveChats();
        break;
      }
      case "setModel":
        if (!isGatewayModel(msg.model)) break;
        this.model = msg.model;
        await config.saveDefaultModel(msg.model).catch(() => undefined);
        this.post({ type: "model", model: this.model });
        break;
      case "setMode": {
        if (msg.mode !== "plan" && msg.mode !== "build") break;
        this.mode = msg.mode;
        this.post({ type: "state", mode: this.mode });
        if (!(await this.gateway.setMode(msg.mode))) this.post({ type: "toast", text: "Could not sync the mode with the gateway" });
        break;
      }
      case "setPermission": await this.changePermission(msg.key, msg.value === true); break;
      case "approve": this.loop.approve(msg.callId, msg.approved, msg.scope === "session" ? "session" : "once"); break;
      case "answer": this.loop.answer(msg.callId, String(msg.answer ?? "")); break;
      case "planDecision": this.loop.decidePlan(msg.callId, msg.approved, msg.feedback); break;
      case "attachActiveFile": this.attachActiveFile(); break;
      case "attachDropped": await this.attachPath(msg.path); break;
      case "attachImage": {
        const chosen = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: "Attach" });
        if (chosen) for (const uri of chosen) await this.attachPath(uri.fsPath);
        break;
      }
      case "persistHistory":
        this.chats.setEntries(msg.id, msg.entries);
        this.saveChats();
        break;
      case "discussPlan": {
        const result = await this.loop.discussPlan(msg.keepChanges === true);
        if (result.ok) { const s = this.loop.conversationSnapshot(); this.chats.setConversation(this.chats.current().id, s.messages, s.imageRefs); this.saveChats(); }
        this.post({ type: "discussPlanResult", ...result });
        break;
      }
      case "finalizePlan":
        if (isGatewayModel(msg.model)) this.model = msg.model;
        void this.loop.finalizePlan(this.model);
        break;
      case "executePlan":
        if (isGatewayModel(msg.model)) this.model = msg.model;
        void this.loop.executePlan(this.model, Array.isArray(msg.stageModels) ? msg.stageModels.filter(isGatewayModel) : undefined);
        break;
      case "openFile": await this.openFile(msg.path, msg.line); break;
      case "openSettingsJson": await vscode.commands.executeCommand("workbench.action.openSettings", "kairo"); break;
    }
  }

  private async attachPath(filePath: string) {
    const res = await fileAttachment(filePath);
    if (!res) return;
    if ("error" in res) void vscode.window.showWarningMessage(res.error);
    else this.post(res);
  }

  /** File references in chat (path or path:line) open in the editor. Workspace files only. */
  private async openFile(rel: string, line?: number) {
    try {
      const abs = resolveWorkspacePath(String(rel || ""));
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
      const ln = Math.max(0, Math.min(doc.lineCount - 1, (Number(line) || 1) - 1));
      await vscode.window.showTextDocument(doc, { preview: true, selection: new vscode.Range(ln, 0, ln, 0) });
    } catch {
      this.post({ type: "toast", text: `Could not open ${String(rel).slice(0, 80)}` });
    }
  }
}
