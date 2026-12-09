import { buildHandover, handoverFromEntries } from "../agent/handover";
import { SupabaseSettings } from "./supabaseSettings";
import * as vscode from "vscode";
import * as path from "path";
import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { HistoryService } from "./history";
import { CodeIndexService } from "./codeIndex";
import { WorkspaceMapService } from "./workspaceMap";
import { TurnInfo, archiveThreshold, buildCarryover, chooseArchiveCut, cutEntries, emptyUsage, markInterrupted, earlierInChat, DETAILED_SUMMARIES, requestRanges, rewindLength, taskStatus, turnViews, RewindPoint } from "./turns";
import { RequestSummaries } from "./summaries";
import { setOutputDir } from "../tools/outputStore";
import { addToChat, addToTurn, emptyTurnUsage, priceUsage } from "./usage";
import type { ChatMessage, ChatSummary, RewindMode } from "../shared/protocol";
import type { SavedChat } from "./chatStore";
import { GatewayClient } from "../gateway/client";
import { isFinalizeCommand } from "../agent/plan";
import { AgentLoop } from "../agent/loop";
import { ChatStore } from "./chatStore";
import * as config from "./config";
import { kairoHtml } from "./webviewHtml";
import { activeEditorAttachment, fileAttachment } from "./attachments";
import { resolveWorkspacePath } from "./paths";
import { GATEWAY_MODES } from "../shared/protocol";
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
  /** Change history + archive (only with a workspace folder and extension storage). */
  private history?: HistoryService;
  /** Saved workspace map (workspace intelligence). */
  private map?: WorkspaceMapService;
  private codeIndex?: CodeIndexService;
  /** The request in progress (set between beginTurn and the matching chatEnd). */
  private openTurn: TurnInfo | null = null;
  /** Settings → Supabase (sign-ins are kept by the gateway; the project choice per workspace). */
  private readonly supabase: SupabaseSettings;
  private starting = false;
  private lastContextWindow?: number;
  private turnsSincePrune = 0;
  /** Detailed + short summaries of requests leaving the word-for-word window (gateway Groq models). */
  private readonly summaries = new RequestSummaries((t) => this.gateway.summarize(t));

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly globalState: vscode.Memento,
    private readonly workspaceState: vscode.Memento = globalState,
    storageUri?: vscode.Uri
  ) {
    this.chats = new ChatStore(this.workspaceState);
    this.model = config.defaultModel();
    this.gateway = new GatewayClient(config.gatewayUrl());
    this.supabase = new SupabaseSettings(this.gateway, this.workspaceState, (m) => this.post(m));
    this.loop = new AgentLoop({
      gateway: this.gateway,
      post: (m) => this.post(m),
      getMode: () => this.mode,
      getRootName: () => vscode.workspace.workspaceFolders?.[0]?.name ?? "workspace",
      getExtraPrompt: config.customInstructions,
      getPermissions: config.permissions,
      getContextNotes: () => this.contextNotes(),
      getSupabase: () => this.supabase.choice(),
      setSupabaseAutoAllow: (on) => this.supabase.setAutoAllow(on),
      saveSupabaseChange: (change) => this.supabase.saveChange(change),
      changesDuringTurn: async () => {
        const turn = this.openTurn;
        if (!turn?.cpBefore || !this.history) return [];
        await this.history.settle();
        return this.history.changes.changedSince(turn.cpBefore).map((r) => ({ path: r.path, source: r.source }));
      },
    });
    this.recoverInterrupted();
    if (storageUri) setOutputDir(path.join(storageUri.fsPath, "kairo-outputs"));
    this.initHistory(storageUri);
    this.initMap(storageUri);
    this.initCodeIndex();
    const current = this.chats.current();
    this.loop.restoreConversation(current.messages, current.imageRefs || []);
    this.disposables.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(config.SECTION)) this.post({ type: "permissions", permissions: config.permissions() });
      if (e.affectsConfiguration(`${config.SECTION}.appearance`)) this.post({ type: "textSizes", textSizes: config.textSizes() });
    }));
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")] };
    webviewView.webview.html = kairoHtml(webviewView.webview, this.extensionUri, config.textSizes());
    webviewView.webview.onDidReceiveMessage((msg: FromWebview) => this.onMessage(msg), null, this.disposables);
    webviewView.onDidDispose(() => { this.view = undefined; if (this.pollTimer) clearInterval(this.pollTimer); });
    void this.refreshStatus();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => void this.refreshStatus(), 5000);
  }

  dispose() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.loop.stop();
    this.supabase.dispose();
    this.history?.dispose();
    this.map?.dispose();
    this.codeIndex?.dispose();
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
      textSizes: config.textSizes(),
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
    this.post({ type: "chatLoaded", id: current.id, entries: current.entries, turns: this.turnViews(current), usage: current.usage || emptyUsage(), askTaskComplete: config.historySettings().askTaskComplete });
    this.postChatList();
  }

  /* ---------------- change history, turns, rewind ---------------- */

  private initHistory(storageUri?: vscode.Uri) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root || !storageUri) return;
    try {
      this.history = new HistoryService(path.join(storageUri.fsPath, "kairo-history"), root, {
        currentChatId: () => this.chats.current().id,
        currentTurnId: () => this.openTurn?.id,
        previousTurnId: () => (this.chats.current().turns || []).filter((t) => t.id !== this.openTurn?.id).at(-1)?.id,
        historyLen: () => this.absLen(),
        chats: () => this.chats.all(),
        note: (text, undoCp) => this.post({ type: "restored", text, undoCp }),
      });
      void this.history.ready.then(() => this.prune()).catch((err) => console.error("Kairo history:", err));
    } catch (err) {
      console.error("Kairo history unavailable:", err);
      this.history = undefined;
    }
  }

  private initMap(storageUri?: vscode.Uri) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || !storageUri) return;
    this.map = new WorkspaceMapService(path.join(storageUri.fsPath, "kairo-map"), folder.uri.fsPath, folder.name, this.gateway, (m) => this.post(m), config.mapAutoRefresh);
    void this.map.ready.then(() => this.post({ type: "mapState", ...this.map!.view() }));
  }

  private initCodeIndex() {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return;
    try { this.codeIndex = new CodeIndexService(root); }
    catch (err) { console.error("Kairo code index unavailable:", err); }
  }

  /** Palette: rebuild the code index from disk and report its size. */
  async rebuildCodeIndex() {
    if (!this.codeIndex) { void vscode.window.showInformationMessage("Open a folder to use the Kairo code index."); return; }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Kairo: indexing workspace" }, () => this.codeIndex!.rebuild());
    const s = this.codeIndex.stats();
    void vscode.window.showInformationMessage(`Kairo code index: ${s.files} files, ${s.symbols} symbols, ${s.chunks} chunks (${s.memoryMB} MB) in ${s.buildMs} ms.${s.truncated ? " File limit reached — some files are not indexed." : ""}`);
  }

  /** Workspace map commands (palette). */
  async analyzeWorkspace() { if (this.map) { await vscode.commands.executeCommand(`${KairoViewProvider.viewType}.focus`); this.post({ type: "mapState", status: "mapping" }); void this.map.analyze(); } }
  async exportWorkspaceMap() { await this.map?.exportMap(); }
  async forgetWorkspaceMap() {
    if (!this.map?.hasMap) { void vscode.window.showInformationMessage("There is no saved workspace map."); return; }
    const ok = await vscode.window.showWarningMessage("Forget the saved workspace map? New chats will no longer use it until you analyze the workspace again.", { modal: true }, "Forget map");
    if (ok === "Forget map") await this.map.forget();
  }

  /** Requests cut off by a VS Code reload: mark them interrupted and offer Continue. */
  private recoverInterrupted() {
    let changed = false;
    for (const chat of this.chats.all()) {
      const cut = markInterrupted(chat.turns);
      if (!cut.length) continue;
      changed = true;
      chat.entries.push({ kind: "error", text: "This request was interrupted (VS Code closed or reloaded before it finished).", resumable: true });
    }
    if (changed) this.saveChats();
  }

  /** Task history rows: the saved chats with their state, size, tokens and changed files. */
  private chatSummaries(): ChatSummary[] {
    const current = this.chats.current().id;
    const filesByChat = new Map<string, Set<string>>();
    if (this.history) {
      for (const r of this.history.changes.list({ source: "ai", limit: 20000 })) {
        if (!r.chatId) continue;
        let set = filesByChat.get(r.chatId);
        if (!set) filesByChat.set(r.chatId, (set = new Set()));
        set.add(r.path);
      }
    }
    return this.chats.list().map((c) => {
      const chat = this.chats.get(c.id)!;
      const live = c.id === current ? { running: this.loop.isBusy || !!this.openTurn, waiting: this.loop.awaitingPlanDecision || this.loop.hasPausedStage } : undefined;
      const last = chat.turns?.at(-1);
      return {
        ...c,
        status: taskStatus(chat, live),
        requests: last?.n ?? chat.archivedTurns ?? 0,
        files: filesByChat.get(c.id)?.size || 0,
        tokens: chat.usage?.total || 0,
        ...(chat.usage?.cost !== undefined ? { cost: chat.usage.cost } : {}),
        ...(last ? { lastRequest: last.text.replace(/\s+/g, " ").slice(0, 100) } : {}),
      };
    });
  }

  private postChatList() { this.post({ type: "chatList", chats: this.chatSummaries(), activeId: this.chats.current().id }); }

  private absLen(chat: SavedChat = this.chats.current()) { return (chat.archivedCount || 0) + this.loop.historyLength; }

  private turnViews(chat: SavedChat) {
    return turnViews(chat.turns || [], (cp) => !!this.history?.isRestorable(cp));
  }

  private postTurns() { this.post({ type: "turns", turns: this.turnViews(this.chats.current()) }); }

  /** System-prompt context: the carried-over task summary and the archive index of this chat. */
  private contextNotes(): string {
    const chat = this.chats.current();
    const parts: string[] = [];
    const map = this.map?.promptSection();
    if (map) parts.push(map);
    if (chat.carryover) parts.push(`# Previous task (carried over)\n${chat.carryover}`);
    const segs = (this.history?.archive.forChat(chat.id) || []).filter((s) => !s.removed);
    if (segs.length) parts.push(earlierInChat(segs));
    return parts.join("\n\n");
  }

  /** Move the oldest requests to the archive when the conversation is too big for the model. */
  private async maybeArchive(chat: SavedChat) {
    if (!this.history) return;
    const messages = this.loop.conversationSnapshot().messages;
    const hs = config.historySettings();
    const cut = chooseArchiveCut(messages, hs.keepRequests, archiveThreshold(hs.archiveThreshold, this.lastContextWindow));
    if (!cut) return;
    const part = messages.slice(0, cut);
    const ranges = requestRanges(part);
    const from = (chat.archivedTurns || 0) + 1;
    const to = (chat.archivedTurns || 0) + Math.max(1, ranges.length);
    // Each request is archived on its own with its summary. The newest one is shown in detail right
    // away, so wait briefly for its summary (usually ready: it was started when the last request
    // finished); the others get theirs in the background.
    const newest = ranges.length ? part.slice(...ranges[ranges.length - 1]) : [];
    const newestSummary = newest.length ? await this.summaries.wait(newest, 8000) : null;
    const base = chat.archivedCount || 0;
    for (let k = 0; k < ranges.length; k++) {
      const [a, b] = ranges[k];
      const msgs = part.slice(a, b);
      const ready = k === ranges.length - 1 ? newestSummary : this.summaries.ready(msgs);
      const seg = await this.history.archive.archive(chat.id, msgs, from + k, from + k, { fromMsg: base + a }, ready);
      if (!ready) {
        const archive = this.history.archive;
        void this.summaries.start(msgs).then((sum) => { if (sum) return archive.setSummary(seg.id, sum); }).catch(() => {});
      }
    }
    this.loop.dropOldest(cut);
    chat.archivedCount = (chat.archivedCount || 0) + cut;
    chat.archivedTurns = to;
    const snap = this.loop.conversationSnapshot();
    this.chats.setConversation(chat.id, snap.messages, snap.imageRefs);
    // Routine (one request sliding out of the window) stays quiet; a bigger move is worth a toast.
    if (to - from >= 1) this.post({ type: "toast", text: `Archived ${to - from + 1} earlier requests — Kairo can still look them up` });
  }

  private async beginTurn(kind: TurnInfo["kind"], text: string): Promise<TurnInfo> {
    const chat = this.chats.current();
    this.loop.normalizeHistory();
    try { await this.maybeArchive(chat); } catch (err) { console.error("Kairo archive:", err); }
    this.backfillSummaries(chat.id);
    const turns = (chat.turns ||= []);
    const turn: TurnInfo = { id: randomUUID(), n: (turns.at(-1)?.n ?? chat.archivedTurns ?? 0) + 1, text: text.slice(0, 2000), kind, ts: Date.now(), histStart: this.absLen(chat), usage: emptyTurnUsage() };
    if (this.history) {
      try {
        await this.history.ready;
        await this.history.settle();
        turn.cpBefore = this.history.changes.checkpoint({ chatId: chat.id, turnId: turn.id, phase: "before", label: text.replace(/\s+/g, " ").slice(0, 80) || "Request", historyLen: turn.histStart }).id;
        this.history.changes.setContext({ chatId: chat.id, turnId: turn.id, task: text });
      } catch (err) { console.error("Kairo checkpoint:", err); }
    }
    turns.push(turn);
    this.openTurn = turn;
    this.postChatList();
    return turn;
  }

  /** chatEnd of the open request: record the "after" restore point and tell the webview. */
  private async finishTurn(error?: string, stopped = false) {
    const turn = this.openTurn;
    if (!turn) return;
    this.openTurn = null;
    const chat = this.chats.current();
    this.loop.normalizeHistory();
    turn.histEnd = this.absLen(chat);
    turn.endTs = Date.now();
    turn.failed = !!error;
    if (stopped) turn.stopped = true;
    if (this.history) {
      try {
        await this.history.settle();
        turn.files = new Set(this.history.changes.list({ turnId: turn.id, source: "ai", limit: 2000 }).map((r) => r.path)).size;
        turn.cpAfter = this.history.changes.checkpoint({ chatId: chat.id, turnId: turn.id, phase: "after", label: `After: ${turn.text.replace(/\s+/g, " ").slice(0, 70)}`, historyLen: turn.histEnd }).id;
      } catch (err) { console.error("Kairo checkpoint:", err); }
      this.history.changes.setContext(null);
    }
    const snap = this.loop.conversationSnapshot();
    this.chats.setConversation(chat.id, snap.messages, snap.imageRefs);
    this.saveChats();
    this.preSummarize(snap.messages);
    // Teach mode is a conversation, not a task: no "Task done?" after every explanation.
    const askComplete = config.historySettings().askTaskComplete && !error && turn.kind === "send" && !this.loop.awaitingPlanDecision && this.mode !== "teach";
    this.post({ type: "turnEnd", turnId: turn.id, files: turn.files || 0, failed: !!error, askComplete: askComplete && !stopped, ...(turn.usage?.requests ? { usage: turn.usage } : {}) });
    this.postTurns();
    this.postChatList();
    if (++this.turnsSincePrune >= 10) { this.turnsSincePrune = 0; void this.prune(); }
  }

  /**
   * Start summarizing the request(s) the next request will move out of the word-for-word window,
   * so their summaries are ready when they are archived.
   */
  private preSummarize(messages: ChatMessage[]) {
    try {
      const hs = config.historySettings();
      const cut = chooseArchiveCut(messages, hs.keepRequests, archiveThreshold(hs.archiveThreshold, this.lastContextWindow));
      if (!cut) return;
      const part = messages.slice(0, cut);
      for (const [a, b] of requestRanges(part).slice(-4)) void this.summaries.start(part.slice(a, b));
    } catch (err) { console.error("Kairo summaries:", err); }
  }

  /**
   * The detailed tier (the newest archived requests) should have model summaries. Fill in any that
   * are missing: the summary model failed earlier (rate limit, gateway off) or the part was archived
   * by an older version. In the background, one call at a time.
   */
  private backfillSummaries(chatId: string) {
    const archive = this.history?.archive;
    if (!archive) return;
    const missing = archive.forChat(chatId).filter((s) => !s.removed).slice(-DETAILED_SUMMARIES).filter((s) => !s.detail);
    for (const seg of missing) {
      void archive.messages(seg.id)
        .then((msgs) => (msgs?.length ? this.summaries.start(msgs) : null))
        .then((sum) => { if (sum && !archive.get(seg.id)?.detail) return archive.setSummary(seg.id, sum); })
        .catch(() => {});
    }
  }

  private async prune() {
    if (!this.history) return;
    try {
      const res = await this.history.prune((chatId) => this.chats.get(chatId)?.completedAt);
      if (res.sealedCheckpoints) this.postTurns();
    } catch (err) { console.error("Kairo prune:", err); }
  }

  private guardIdle(action: string): boolean {
    if (this.loop.isBusy || this.openTurn || this.starting) { void vscode.window.showWarningMessage(`Stop the current task before ${action}.`); return false; }
    if (this.loop.hasPausedStage) { void vscode.window.showWarningMessage(`Resume or discuss the paused plan before ${action}.`); return false; }
    return true;
  }

  /** Rewind to before/after a request: chat, files, or both. Your own edits are never replaced silently. */
  private async rewind(turnId: string, point: RewindPoint, mode: RewindMode) {
    if (!this.guardIdle("rewinding")) return;
    const chat = this.chats.current();
    const turn = chat.turns?.find((t) => t.id === turnId);
    if (!turn) { this.post({ type: "toast", text: "This request has no restore point" }); return; }
    const wantChat = mode !== "files", wantFiles = mode !== "chat";
    const cpId = point === "before" ? turn.cpBefore : turn.cpAfter;
    let plan: Awaited<ReturnType<HistoryService["planRestore"]>> | null = null;
    if (wantFiles) {
      if (!this.history || !cpId) { this.post({ type: "toast", text: "No file restore point for that moment" }); return; }
      plan = await this.history.planRestore(cpId);
      if (!plan) { this.post({ type: "toast", text: "That restore point is missing" }); return; }
      if ("sealed" in plan) { void vscode.window.showInformationMessage("Files from that point can no longer be restored — older history was pruned (Settings › Kairo › History). You can still rewind the chat only."); return; }
    }
    const histLen = wantChat ? rewindLength(turn, point) : null;
    if (wantChat && histLen === null) { this.post({ type: "toast", text: "That request did not finish — rewind to before it instead" }); return; }
    const filePlan = plan && !("sealed" in plan) ? plan : null;
    const later = (chat.turns || []).filter((t) => (point === "before" ? t.n >= turn.n : t.n > turn.n)).length;
    const list = (xs: string[]) => xs.slice(0, 6).join(", ") + (xs.length > 6 ? ` and ${xs.length - 6} more` : "");
    const detail: string[] = [];
    if (wantChat) detail.push(later ? `${later} request${later === 1 ? "" : "s"} will be removed from this chat. Kairo keeps them in its archive, so they stay searchable.` : "The chat is already at this point.");
    if (filePlan) detail.push(filePlan.targets.length ? `${filePlan.targets.length} file${filePlan.targets.length === 1 ? "" : "s"} will be restored: ${list(filePlan.targets.map((t) => t.path))}. You can undo the file restore afterwards.` : "Files already match this point.");
    if ((!wantChat || !later) && (!filePlan || !filePlan.targets.length)) { this.post({ type: "toast", text: "Already at this point" }); return; }
    const buttons = ["Rewind"];
    if (filePlan?.humanPaths.length) {
      detail.push(`Your own edits made after that point are in: ${list(filePlan.humanPaths)}. “Rewind” replaces them as well (undo is available); “Keep my edits” leaves those files untouched.`);
      buttons.push("Keep my edits");
    }
    const where = point === "before" ? `before request ${turn.n}` : `after request ${turn.n}`;
    const what = mode === "both" ? "chat and files" : mode === "chat" ? "the chat" : "files";
    const choice = await vscode.window.showWarningMessage(`Rewind ${what} to ${where}?`, { modal: true, detail: detail.join("\n\n") }, ...buttons);
    if (!choice) return;
    let restoredNote: { text: string; undoCp?: string } | null = null;
    if (filePlan && this.history && cpId) {
      const finalPlan = choice === "Keep my edits" ? await this.history.planRestore(cpId, true) : filePlan;
      if (finalPlan && !("sealed" in finalPlan) && finalPlan.targets.length) {
        const res = await this.history.applyRestore(finalPlan);
        let text = `Restored ${res.restored.length} file${res.restored.length === 1 ? "" : "s"} to ${where}.`;
        if (finalPlan.skipped.length) text += ` Kept your edits in ${list(finalPlan.skipped)}.`;
        if (res.failed.length) text += ` Not restored: ${res.failed.map((f) => `${f.path} (${f.error})`).join("; ")}.`;
        restoredNote = { text, undoCp: res.undo.id };
      }
    }
    if (wantChat && histLen !== null) {
      const original = chat.entries.find((e) => e.kind === "user" && e.turnId === turn.id);
      await this.rewindChat(chat, turn, point, histLen);
      if (restoredNote) chat.entries.push({ kind: "restore", ...restoredNote });
      this.saveChats();
      this.sendChatState();
      if (point === "before" && original && original.kind === "user") this.post({ type: "composerFill", text: original.text });
    } else if (restoredNote) {
      this.post({ type: "restored", ...restoredNote });
    }
    this.postTurns();
  }

  private async rewindChat(chat: SavedChat, turn: TurnInfo, point: RewindPoint, target: number) {
    const base = chat.archivedCount || 0;
    const snap = this.loop.conversationSnapshot();
    let messages: ChatMessage[] = snap.messages;
    let removed: ChatMessage[] = [];
    if (target >= base) {
      removed = messages.slice(target - base);
      messages = messages.slice(0, target - base);
    } else if (this.history) {
      // The target is inside archived messages: bring that part back from the archive.
      const segs = this.history.archive.forChat(chat.id).filter((s) => s.fromMsg !== undefined && !s.removed).sort((a, b) => a.fromMsg! - b.fromMsg!);
      const seg = segs.find((s) => s.fromMsg! <= target && target < s.toMsg!) || segs.find((s) => s.fromMsg! >= target);
      if (seg) {
        const back = segs.filter((s) => s.fromMsg! >= seg.fromMsg!);
        const restored: ChatMessage[] = [];
        for (const s of back) restored.push(...((await this.history.archive.messages(s.id)) || []));
        const all = [...restored, ...messages];
        const keep = Math.max(0, target - seg.fromMsg!);
        removed = all.slice(keep);
        messages = all.slice(0, keep);
        await this.history.archive.deleteChat(chat.id, (s) => back.includes(s));
        chat.archivedCount = seg.fromMsg;
        chat.archivedTurns = seg.fromTurn - 1;
      }
    }
    if (removed.length && this.history) {
      await this.history.archive.archive(chat.id, removed, turn.n, chat.turns?.at(-1)?.n ?? turn.n, { removed: true }).catch(() => undefined);
    }
    this.loop.restoreConversation(messages, snap.imageRefs);
    this.chats.setConversation(chat.id, messages, snap.imageRefs);
    chat.turns = (chat.turns || []).filter((t) => (point === "before" ? t.n < turn.n : t.n <= turn.n));
    const entries = cutEntries(chat.entries, turn.id, point);
    if (entries) this.chats.setEntries(chat.id, entries);
  }

  /** Undo a file restore / revert (restores the checkpoint taken just before it). */
  private async restoreCheckpoint(cpId: string) {
    if (!this.guardIdle("restoring files") || !this.history) return;
    const plan = await this.history.planRestore(cpId);
    if (!plan) { this.post({ type: "toast", text: "That restore point is missing" }); return; }
    if ("sealed" in plan) { this.post({ type: "toast", text: "That restore point was pruned" }); return; }
    if (!plan.targets.length) { this.post({ type: "toast", text: "Files already match" }); return; }
    let keep = false;
    if (plan.humanPaths.length) {
      const c = await vscode.window.showWarningMessage("Undo the restore?", { modal: true, detail: `You edited ${plan.humanPaths.join(", ")} since then. “Undo” replaces those edits too; “Keep my edits” skips those files.` }, "Undo", "Keep my edits");
      if (!c) return;
      keep = c === "Keep my edits";
    }
    const finalPlan = keep ? await this.history.planRestore(cpId, true) : plan;
    if (!finalPlan || "sealed" in finalPlan) return;
    const res = await this.history.applyRestore(finalPlan);
    this.post({ type: "restored", text: `Undid it: ${res.restored.length} file${res.restored.length === 1 ? "" : "s"} put back.${res.failed.length ? ` Failed: ${res.failed.map((f) => `${f.path} (${f.error})`).join("; ")}.` : ""}`, undoCp: res.undo.id });
    this.postTurns();
  }

  private async revertChanges(ids: string[], label: string) {
    if (!this.guardIdle("reverting") || !this.history) return;
    const files = [...new Set(ids.map((id) => this.history!.changes.get(id)?.path).filter(Boolean))] as string[];
    if (!files.length) { this.post({ type: "toast", text: "Those changes are no longer in the history" }); return; }
    const ok = await vscode.window.showWarningMessage(`Revert ${label}?`, { modal: true, detail: `${files.length} file${files.length === 1 ? "" : "s"}: ${files.slice(0, 8).join(", ")}${files.length > 8 ? "…" : ""}. A file that was edited again later is left as it is. You can undo this.` }, "Revert");
    if (ok !== "Revert") return;
    const res = await this.history.revert(ids, label);
    if (res.reverted.length) this.post({ type: "restored", text: `Reverted ${label}: ${res.reverted.join(", ")}.${res.conflicts.length ? ` Kept (edited later): ${res.conflicts.map((c) => c.path).join(", ")}.` : ""}`, undoCp: res.undo?.id });
    else void vscode.window.showWarningMessage(`Nothing was reverted: ${res.conflicts.map((c) => `${c.path} — ${c.reason}`).join("; ")}`);
    this.postTurns();
  }

  private async sendChanges(scope: "chat" | "workspace") {
    if (!this.history) { this.post({ type: "changes", scope, groups: [], stats: { records: 0, checkpoints: 0, oldestRestorable: null } }); return; }
    await this.history.ready;
    await this.history.settle();
    this.post({ type: "changes", scope, groups: this.history.groups(scope), stats: this.history.changes.stats() });
  }

  private async sendDiff(ids: string[], rel: string, title: string) {
    if (!this.history) return;
    await this.history.settle();
    const recs = ids.map((id) => this.history!.changes.get(id)).filter((r) => r && r.path === rel);
    const view = await this.history.changes.sideBySide(ids, rel);
    const added = view.rows.filter((r) => r.right?.added).length, removed = view.rows.filter((r) => r.left?.removed).length;
    this.post({ type: "diff", path: rel, title, ids, ...view, missing: view.missing || !recs.length, added, removed });
    // Looking at a diff counts as reviewing those changes.
    if (recs.length && !view.missing) this.history.changes.markReviewed(ids);
  }

  /**
   * Continue the last request after it failed, was stopped, or was cut off by a reload. Runs as a
   * new request (its own rewind point) that picks up the same conversation.
   */
  private async resumeTurn() {
    if (this.loop.awaitingPlanDecision) { this.post({ type: "toast", text: "Answer the plan question first" }); return; }
    if (this.loop.hasPausedStage) { this.post({ type: "toast", text: "Use Resume on the paused plan" }); return; }
    if (this.loop.isBusy || this.openTurn || this.starting) { this.post({ type: "toast", text: "Kairo is still working" }); return; }
    if (!vscode.workspace.workspaceFolders?.length) { this.post({ type: "toast", text: "Open a workspace folder first" }); return; }
    const chat = this.chats.current();
    const last = (chat.turns || []).filter((t) => t.kind !== "plan").at(-1);
    if (!last) { this.post({ type: "toast", text: "Nothing to continue" }); return; }
    this.loop.normalizeHistory();
    // Interrupted before anything was saved (VS Code closed mid-request): send the request again.
    const nothingSaved = this.absLen(chat) <= last.histStart;
    const original = last.kind === "resume" ? last.text.replace(/^Continue: /, "") : last.text;
    this.starting = true;
    let turn: TurnInfo;
    try { turn = await this.beginTurn("resume", `Continue: ${original}`); } finally { this.starting = false; }
    this.post({ type: "resumeStart", turnId: turn.id, text: original.replace(/\s+/g, " ").slice(0, 140) });
    // Hand the next attempt the stopped one's working notes, actions and error (see agent/handover.ts).
    const handover = nothingSaved ? "" : buildHandover(handoverFromEntries(chat.entries || []));
    void this.loop.send(nothingSaved ? original : "", [], this.model, { turnId: turn.id, resume: true, ...(handover ? { handover } : {}) });
  }

  /** "Task done": mark this chat complete and continue in a new chat that carries a summary. */
  private async completeTask() {
    if (!this.guardIdle("starting a new task")) return;
    const chat = this.chats.current();
    if (!chat.messages.length && !chat.entries.length) return;
    chat.completedAt = Date.now();
    const files = this.history ? [...new Set(this.history.changes.list({ chatId: chat.id, source: "ai", limit: 2000 }).map((r) => r.path))] : [];
    const archived = (this.history?.archive.forChat(chat.id) || []).filter((s) => !s.removed).map((s) => s.summary);
    const carryover = buildCarryover(chat.title, chat.messages, archived, files, chat.id);
    this.loop.clear();
    const next = this.chats.create();
    next.carryover = carryover;
    next.entries = [{ kind: "carryover", title: chat.title, summary: carryover }];
    this.loop.restoreConversation([], []);
    this.sendChatState();
    this.saveChats();
    void this.prune();
  }

  private async refreshStatus() {
    const ok = await this.gateway.health();
    this.post({ type: "health", ok });
    if (!ok) return;
    const state = await this.gateway.getState();
    if (state?.mode && GATEWAY_MODES.includes(state.mode) && state.mode !== this.mode) { this.mode = state.mode; this.post({ type: "state", mode: this.mode }); }
  }

  /** Every host → webview message goes through here; a finished turn also saves the conversation. */
  /** Microphone button: recording happens in the gateway (webviews cannot use the microphone). */
  private async voice(action: "start" | "stop" | "cancel") {
    try {
      if (action === "start") {
        this.post({ type: "voiceState", state: "starting" });
        const r = await this.gateway.stt("start");
        this.post({ type: "voiceState", state: "recording", maxSeconds: r.recording?.maxSeconds ?? 300 });
      } else if (action === "stop") {
        this.post({ type: "voiceState", state: "transcribing" });
        const r = await this.gateway.stt("stop");
        this.post({ type: "voiceState", state: "idle", text: r.text || "", note: r.text ? undefined : r.note, engine: r.engine });
      } else {
        await this.gateway.stt("cancel").catch(() => undefined);
        this.post({ type: "voiceState", state: "idle" });
      }
    } catch (err: any) {
      const message = String(err?.message || err);
      this.post({ type: "voiceState", state: "idle", error: message });
      if (/not downloaded|not installed|npm install/i.test(message)) {
        const pick = await vscode.window.showWarningMessage(message, "Open gateway dashboard");
        if (pick) void vscode.env.openExternal(vscode.Uri.parse(this.gateway.url));
      }
    }
  }

  post(msg: ToWebview) {
    if (msg.type === "chatEnd") {
      const snapshot = this.loop.conversationSnapshot();
      this.chats.setConversation(this.chats.current().id, snapshot.messages, snapshot.imageRefs);
      this.saveChats();
      if (this.openTurn) void this.finishTurn(msg.error, !!msg.stopped);
    } else if (msg.type === "usage") {
      msg = priceUsage(msg, config.usagePrices());
      const chat = this.chats.current();
      addToChat((chat.usage ||= emptyUsage()), msg);
      if (this.openTurn) addToTurn((this.openTurn.usage ||= emptyTurnUsage()), msg);
      if (msg.contextWindow) this.lastContextWindow = msg.contextWindow;
      void this.view?.webview.postMessage(msg);
      void this.view?.webview.postMessage({ type: "chatUsage", usage: chat.usage } satisfies ToWebview);
      return;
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
        if (state?.mode && GATEWAY_MODES.includes(state.mode)) this.mode = state.mode;
        this.postInit();
        if (this.map) { await this.map.ready; this.post({ type: "mapState", ...this.map.view() }); }
        this.sendChatState();
        this.post({ type: "planCleared" });
        void this.refreshStatus();
        void this.supabase.handle({ action: "refresh" });
        break;
      }
      case "supabase": await this.supabase.handle(msg); break;
      case "mapAnalyze":
        if (!this.map) { this.post({ type: "toast", text: "Open a workspace folder to map it" }); break; }
        void this.map.analyze();
        break;
      case "mapExport": await this.map?.exportMap(); break;
      case "mapOpen": await this.map?.openMap(); break;
      case "send": {
        // Typing "finalize" / "finalize the plan" does what the Finalize Plan button does.
        if (this.loop.hasDraft && !this.loop.isBusy && isFinalizeCommand(String(msg.text ?? ""))) {
          if (isGatewayModel(msg.model)) this.model = msg.model;
          this.post({ type: "finalizeFromChat" });
          void this.loop.finalizePlan(this.model);
          break;
        }
        // A plan waiting for a choice must be answered on its card (Finalize, Keep discussing, Approve…).
        if (this.loop.awaitingPlanDecision) { this.post({ type: "chatEnd", error: "Please choose an option on the plan first (Finalize, Keep discussing, or Approve)." }); return; }
        if (!vscode.workspace.workspaceFolders?.length) { this.post({ type: "chatEnd", error: "Open a workspace folder first." }); return; }
        if (this.loop.isBusy || this.openTurn || this.starting) { this.post({ type: "toast", text: "Kairo is still working" }); return; }
        if (isGatewayModel(msg.model)) this.model = msg.model;
        const text = String(msg.text ?? "");
        this.starting = true;
        let turn: TurnInfo;
        try { turn = await this.beginTurn("send", text); } finally { this.starting = false; }
        void this.loop.send(text, [...(msg.attachments || [])], this.model, { turnId: turn.id });
        break;
      }
      case "rewind": await this.rewind(msg.turnId, msg.point === "after" ? "after" : "before", msg.mode === "chat" || msg.mode === "files" ? msg.mode : "both"); break;
      case "restoreCheckpoint": await this.restoreCheckpoint(String(msg.cpId)); break;
      case "listChanges": await this.sendChanges(msg.scope === "workspace" ? "workspace" : "chat"); break;
      case "getDiff": await this.sendDiff(Array.isArray(msg.ids) ? msg.ids.map(String) : [], String(msg.path), String(msg.title || "")); break;
      case "openNativeDiff":
        try { await this.history?.openNativeDiff(Array.isArray(msg.ids) ? msg.ids.map(String) : [], String(msg.path)); }
        catch (err: any) { this.post({ type: "toast", text: String(err?.message || err) }); }
        break;
      case "revertChanges": await this.revertChanges(Array.isArray(msg.ids) ? msg.ids.map(String) : [], String(msg.label || "these changes").slice(0, 120)); break;
      case "clearUndoHistory": {
        if (!this.history || !this.guardIdle("clearing undo history")) break;
        const ok = await vscode.window.showWarningMessage("Clear undo history?", { modal: true, detail: "All restore points up to now are sealed: files can no longer be restored to them (chat rewind still works). Stored file versions are deleted to free space." }, "Clear");
        if (ok !== "Clear") break;
        const res = await this.history.clearUndoHistory();
        this.post({ type: "toast", text: `Undo history cleared (${res.sealedCheckpoints} restore points)` });
        this.postTurns();
        await this.sendChanges("chat");
        break;
      }
      case "taskComplete": await this.completeTask(); break;
      case "resumeTurn": await this.resumeTurn(); break;
      case "markReviewed": {
        if (!this.history || !Array.isArray(msg.ids)) break;
        const n = this.history.changes.markReviewed(msg.ids.map(String));
        if (n) this.post({ type: "toast", text: `Marked ${n} change${n === 1 ? "" : "s"} reviewed` });
        await this.sendChanges(msg.scope === "workspace" ? "workspace" : "chat");
        break;
      }
      case "stop": this.loop.stop(); break;
      case "newChat": this.newChat(); break;
      case "listChats": this.postChatList(); break;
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
        void this.history?.archive.deleteChat(msg.id);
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
        if (!GATEWAY_MODES.includes(msg.mode)) break;
        this.mode = msg.mode;
        this.post({ type: "state", mode: this.mode });
        // A running request keeps the mode it started with; the switch is pointed out to the model next time.
        if (this.loop.isBusy) this.post({ type: "toast", text: `${msg.mode[0].toUpperCase()}${msg.mode.slice(1)} mode applies from your next message — Kairo is finishing the current one` });
        if (!(await this.gateway.setMode(msg.mode))) this.post({ type: "toast", text: "Could not sync the mode with the gateway" });
        break;
      }
      case "setPermission": await this.changePermission(msg.key, msg.value === true); break;
      case "setTextSize": {
        try { await config.setTextSize(msg.key, msg.value); }
        catch (e: any) { this.post({ type: "toast", text: `Could not save the text size: ${e?.message || e}` }); }
        this.post({ type: "textSizes", textSizes: config.textSizes() });
        break;
      }
      case "approve": this.loop.approve(msg.callId, msg.approved, msg.scope === "session" ? "session" : msg.scope === "project" ? "project" : "once", typeof msg.feedback === "string" ? msg.feedback.trim().slice(0, 6000) : undefined); break;
      case "answer": this.loop.answer(msg.callId, String(msg.answer ?? "")); break;
      case "planDecision": this.loop.decidePlan(msg.callId, msg.approved, msg.feedback); break;
      case "review": if (typeof msg.callId === "string") void this.loop.review(msg.callId); break;
      case "attachActiveFile": this.attachActiveFile(); break;
      case "attachDropped": await this.attachPath(msg.path); break;
      case "voice": await this.voice(msg.action); break;
      case "loadImages": {
        const ids = (Array.isArray(msg.ids) ? msg.ids : []).map(String).filter((id) => /^image_[a-f0-9]{64}$/.test(id)).slice(0, 8);
        const images: { id: string; dataUrl: string }[] = [];
        for (const id of ids) { const dataUrl = await this.gateway.imageDataUrl(id); if (dataUrl) images.push({ id, dataUrl }); }
        this.post({ type: "imagesLoaded", key: String(msg.key || ""), images });
        break;
      }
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
      case "executePlan": {
        if (this.loop.isBusy || this.openTurn || this.starting) break;
        if (isGatewayModel(msg.model)) this.model = msg.model;
        let title = "the plan";
        try { title = JSON.parse(this.loop.plan || "{}").title || title; } catch { /* untitled */ }
        this.starting = true;
        try { await this.beginTurn("plan", `Execute plan: ${title}`); } finally { this.starting = false; }
        void this.loop.executePlan(this.model, Array.isArray(msg.stageModels) ? msg.stageModels.filter(isGatewayModel) : undefined);
        break;
      }
      case "openFile": await this.openFile(msg.path, msg.line, msg.endLine); break;
      case "openSettingsJson": await vscode.commands.executeCommand("workbench.action.openSettings", "kairo"); break;
    }
  }

  private async attachPath(filePath: string) {
    const res = await fileAttachment(filePath);
    if (!res) return;
    if ("error" in res) void vscode.window.showWarningMessage(res.error);
    else this.post(res);
  }

  /**
   * File references in chat (path, path:line or path:start-end) open in the editor, with the
   * line or range selected. Workspace files only. If the exact path doesn't exist (the model
   * shortened it), a unique workspace file ending with that path is opened instead.
   */
  private async openFile(rel: string, line?: number, endLine?: number) {
    const ref = String(rel || "").trim().replace(/^\.\/+/, "");
    try {
      let uri: vscode.Uri | undefined;
      try {
        const abs = resolveWorkspacePath(ref);
        await vscode.workspace.fs.stat(vscode.Uri.file(abs));
        uri = vscode.Uri.file(abs);
      } catch {
        const found = ref && !ref.includes("..") ? await vscode.workspace.findFiles(`**/${ref}`, "**/{node_modules,.git}/**", 2) : [];
        if (found.length === 1) uri = found[0];
      }
      if (!uri) throw new Error("not found");
      const doc = await vscode.workspace.openTextDocument(uri);
      const clamp = (n: number) => Math.max(0, Math.min(doc.lineCount - 1, n - 1));
      const start = clamp(Number(line) || 1);
      const end = endLine && Number(endLine) >= (Number(line) || 1) ? clamp(Number(endLine)) : start;
      const range = new vscode.Range(start, 0, end, end > start ? doc.lineAt(end).text.length : 0);
      const editor = await vscode.window.showTextDocument(doc, { preview: true, selection: range });
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch {
      this.post({ type: "toast", text: `Could not find ${ref.slice(0, 80)} in this workspace` });
    }
  }

}

