import type { MetaDiagnosticLog } from "./metaDiagnostics";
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
import { chatGPTConnection } from "../gateway/chatgpt";
import { deepseekConnection } from "../gateway/deepseek";
import { deepseekAccounts } from "../gateway/deepseek-accounts";
import { chromeUserDataDir, listChromeProfiles, chromeExecutable, openChromeProfile, LinkSession } from "./chromeProfiles";
import { setWorkerReportHandler } from "../gateway/deepseek-workers";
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
import type { Attachment, QueueItemView, UserActionView } from "../shared/protocol";
import { RunBuffer, QueuedMessage, busyWriterNote, changesByOthers, changesFiles, keepEvent, liveState, otherChatsNote, planConflictText, planFiles, rethinkMessage, startable } from "./chatRuns";
import { currentRunContext } from "../tools/runContext";

/** One chat's agent and what it is doing. Every chat has its own; several can run at once. */
interface ChatSession {
  chatId: string;
  loop: AgentLoop;
  /** The request in progress (set between beginTurn and the matching chatEnd). */
  openTurn: TurnInfo | null;
  starting: boolean;
  /** Mode of the request in progress (the mode buttons can change meanwhile). */
  runMode: GatewayMode;
  /** Prevent browser-model conversations going to the summary side model. */
  runModel?: GatewayModel;
  /** The request in progress changes files (holds the single "writer" place). */
  writer: boolean;
  /** Live events of the request in progress, for playing back when the chat is opened. */
  run: RunBuffer | null;
  lastContextWindow?: number;
}

/** Events that can change a chat's state in the chat list (running, needs you…). */
const LIST_EVENTS = new Set<ToWebview["type"]>(["busy", "chatEnd", "approvalRequest", "imageApprovalRequest", "questionRequest", "terminalRequest", "planProposal", "draftPlan", "planReady", "approvalResult", "terminalEnd", "planCleared", "autoApproved"]);
const QUEUE_KEY = "kairo.queue.v1";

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
  /** Each chat's agent (created when needed; idle ones are dropped). */
  private sessions = new Map<string, ChatSession>();
  /** The chat whose request changes files right now (only one at a time). */
  private writerId: string | null = null;
  /** Messages waiting to start, oldest first. */
  private queue: QueuedMessage[] = [];
  /** Terminal commands allowed "for this session", shared by all chats. */
  private readonly sessionAllowed = new Set<string>();
  private listTimer?: ReturnType<typeof setTimeout>;
  private chats: ChatStore;
  private model: GatewayModel;
  private mode: GatewayMode = "plan";
  private pollTimer?: ReturnType<typeof setInterval>;
  private disposables: vscode.Disposable[] = [];
  private permissionChanging = false;
  private readonly chatgptConnecting = new Set<string>();
  /** AbortControllers of in-flight ChatGPT connection attempts, by chat id. */
  private readonly chatgptAborts = new Map<string, AbortController>();
  /** Change history + archive (only with a workspace folder and extension storage). */
  private history?: HistoryService;
  /** Saved workspace map (workspace intelligence). */
  private map?: WorkspaceMapService;
  private codeIndex?: CodeIndexService;
  /** Settings → Supabase (sign-ins are kept by the gateway; the project choice per workspace). */
  private readonly supabase: SupabaseSettings;
  private turnsSincePrune = 0;
  /** Detailed + short summaries of requests leaving the word-for-word window (gateway Groq models). */
  private readonly summaries = new RequestSummaries((t) => this.gateway.summarize(t));

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly globalState: vscode.Memento,
    private readonly workspaceState: vscode.Memento = globalState,
    storageUri?: vscode.Uri,
    secrets?: vscode.SecretStorage,
    metaDiagnostics?: MetaDiagnosticLog
  ) {
    this.chats = new ChatStore(this.workspaceState);
    this.model = config.defaultModel();
    this.gateway = new GatewayClient(config.gatewayUrl(), { getToken: async () => await secrets?.get("kairo.metaBridgeToken"), getPort: config.metaBridgePort, log: entry => metaDiagnostics?.record(entry), trace: (event, text) => metaDiagnostics?.trace(event, text) });
    this.supabase = new SupabaseSettings(this.gateway, this.workspaceState, (m) => this.post(m));
    this.recoverInterrupted();
    this.queue = this.loadQueue();
    if (storageUri) setOutputDir(path.join(storageUri.fsPath, "kairo-outputs"));
    this.initHistory(storageUri);
    this.initMap(storageUri);
    this.initCodeIndex();
    this.session(this.chats.current().id);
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
    if (this.listTimer) clearTimeout(this.listTimer);
    for (const s of this.sessions.values()) s.loop.dispose();
    this.supabase.dispose();
    this.history?.dispose();
    this.map?.dispose();
    this.codeIndex?.dispose();
    for (const d of this.disposables) d.dispose();
  }

  /* ---------------- commands ---------------- */

  /** A new chat. Never blocked: a chat that is still working carries on in the background. */
  newChat() {
    this.chats.create(this.keepChat);
    this.session(this.chats.current().id);
    this.sendChatState();
    this.saveChats();
    this.dropIdleSessions();
  }

  stopGeneration() { this.cur.loop.stop(); }
  refreshMetaInstructions() { this.gateway.resetMetaContext(); }

  /* ---------------- chats running side by side ---------------- */

  /** The chat's agent, created (from the saved conversation) when first needed. */
  private session(chatId: string): ChatSession {
    const existing = this.sessions.get(chatId);
    if (existing) return existing;
    const s = { chatId, openTurn: null, starting: false, runMode: this.mode, writer: false, run: null } as unknown as ChatSession;
    s.loop = new AgentLoop({
      gateway: this.gateway,
      chatId,
      sessionAllowedCommands: this.sessionAllowed,
      post: (m) => this.postFrom(s, m),
      getMode: () => s.runMode,
      getRootName: () => vscode.workspace.workspaceFolders?.[0]?.name ?? "workspace",
      getExtraPrompt: config.customInstructions,
      getPermissions: config.permissions,
      getContextNotes: () => this.contextNotes(s),
      getSupabase: () => this.supabase.choice(),
      setSupabaseAutoAllow: (on) => this.supabase.setAutoAllow(on),
      saveSupabaseChange: (change) => this.supabase.saveChange(change),
      changesDuringTurn: async () => {
        const turn = s.openTurn;
        if (!turn?.cpBefore || !this.history) return [];
        await this.history.settle();
        return this.history.changes.changedSince(turn.cpBefore).map((r) => ({ path: r.path, source: r.source }));
      },
    });
    const chat = this.chats.get(chatId);
    if (chat) s.loop.restoreConversation(chat.messages, chat.imageRefs || []);
    this.sessions.set(chatId, s);
    return s;
  }

  /** The open chat's agent. */
  private get cur(): ChatSession { return this.session(this.chats.current().id); }
  private isOpen(s: ChatSession): boolean { return this.chats.current()?.id === s.chatId; }
  private running(s: ChatSession): boolean { return s.loop.isBusy || !!s.openTurn || s.starting; }
  /** Waiting for the user: an approval, a question, or a plan choice. */
  private needsYou(s: ChatSession): boolean { return s.loop.waitingForUser || (!s.loop.isBusy && (s.loop.awaitingPlanDecision || s.loop.hasPausedStage)); }
  private titleOf = (id: string) => this.chats.get(id)?.title;
  /** Chats that must not be dropped as "empty": something runs, waits or is queued in them. */
  private keepChat = (id: string): boolean => {
    const s = this.sessions.get(id);
    return (!!s && (this.running(s) || this.needsYou(s))) || this.queue.some((q) => q.chatId === id) || this.writerId === id;
  };

  /** Forget agents of chats that are closed and idle (they are rebuilt from the saved chat when needed). */
  private dropIdleSessions() {
    const open = this.chats.current()?.id;
    for (const [id, s] of this.sessions) {
      if (id === open || this.running(s) || s.loop.hasDraft || s.loop.plan || s.loop.hasPausedStage || s.loop.waitingForUser || s.run || this.queue.some((q) => q.chatId === id)) continue;
      s.loop.dispose();
      this.sessions.delete(id);
    }
  }

  /**
   * Every event of a chat's agent comes through here. Bookkeeping happens for every chat; the
   * webview only gets the open chat's events. While a request runs, its events are also kept so
   * the chat can be played back when it is opened.
   */
  private postFrom(s: ChatSession, msg: ToWebview, opts: { keepOnly?: boolean } = {}) {
    const chat = this.chats.get(s.chatId);
    if (msg.type === "turnReview") {
      if (!chat) return;
      const list = chat.turnReviews ||= [];
      const review = msg.review;
      const i = list.findIndex((r) => r.turnId === review.turnId);
      // Ignore late results for a deleted/rewound turn.
      if (i < 0 && msg.review.status !== "running") return;
      if (i < 0) list.push(msg.review); else list[i] = msg.review;
      if (list.length > 100) list.splice(0, list.length - 100);
      this.saveChats();
      if (this.isOpen(s)) this.post(msg);
      return;
    }
    if (msg.type === "chatEnd") {
      const snapshot = s.loop.conversationSnapshot();
      if (chat) this.chats.setConversation(s.chatId, snapshot.messages, snapshot.imageRefs);
      this.saveChats();
    } else if (msg.type === "usage") {
      msg = priceUsage(msg, config.usagePrices());
      if (chat) addToChat((chat.usage ||= emptyUsage()), msg);
      if (s.openTurn) addToTurn((s.openTurn.usage ||= emptyTurnUsage()), msg);
      if (msg.contextWindow) s.lastContextWindow = msg.contextWindow;
      if (this.isOpen(s) && chat) {
        this.post(msg);
        this.post({ type: "chatUsage", usage: chat.usage || emptyUsage() });
      }
      return;
    }
    if (s.run) keepEvent(s.run, msg);
    // A plan's second opinion can finish after the request ended: off screen, keep it with the
    // chat's unseen events so the card does not stay on "checking…" when the chat is opened.
    else if (msg.type === "reviewResult" && chat?.pending && !this.isOpen(s)) keepEvent(chat.pending, msg);
    if (!opts.keepOnly && this.isOpen(s)) this.post(msg);
    if (LIST_EVENTS.has(msg.type)) this.scheduleChatList();
    if (msg.type === "chatEnd" && s.openTurn) void this.finishTurn(s, msg.error, !!msg.stopped);
  }

  /** A choice the user made on a card: the agent already has it; keep it for playback. */
  private keepUserAction(s: ChatSession, action: UserActionView) {
    this.postFrom(s, { type: "userAction", action }, { keepOnly: true });
    this.scheduleChatList();
  }

  private scheduleChatList() {
    if (this.listTimer) return;
    this.listTimer = setTimeout(() => { this.listTimer = undefined; this.postChatList(); }, 120);
  }

  /** Changes files and someone else is already doing that. */
  private writerBlocked(chatId: string): boolean { return !!this.writerId && this.writerId !== chatId; }

  /* ---------------- the queue ---------------- */

  private loadQueue(): QueuedMessage[] {
    const saved = this.workspaceState.get<QueuedMessage[]>(QUEUE_KEY, []);
    return Array.isArray(saved) ? saved.filter((q) => q && typeof q.id === "string" && this.chats.get(q.chatId)) : [];
  }
  private saveQueue() { void Promise.resolve(this.workspaceState.update(QUEUE_KEY, this.queue)).catch(() => undefined); }

  private queueViews(): QueueItemView[] {
    return this.queue.map((q) => {
      const s = this.sessions.get(q.chatId);
      const ahead = this.queue.find((o) => o.chatId === q.chatId);
      const waitingFor = s && this.running(s) ? "waits for this chat's current request to finish"
        : ahead && ahead.id !== q.id ? "waits for the message before it"
        : s && this.needsYou(s) ? "waits for you to answer in this chat"
        : changesFiles(q) && this.writerBlocked(q.chatId) ? `waits for “${this.titleOf(this.writerId!) || "another chat"}” to finish changing files`
        : "starting…";
      return { id: q.id, chatId: q.chatId, chatTitle: this.titleOf(q.chatId) || "New conversation", text: q.text.slice(0, 400), mode: q.mode, kind: q.kind, waitingFor };
    });
  }
  private postQueue() { this.post({ type: "queue", items: this.queueViews() }); }

  private enqueue(item: Omit<QueuedMessage, "id" | "createdAt">) {
    this.queue.push({ ...item, id: randomUUID(), createdAt: Date.now() });
    this.saveQueue();
    this.postQueue();
    this.postChatList();
    this.pumpQueue();
  }

  /** Start every queued message that can start now. */
  private pumpQueue() {
    if (!this.queue.length) return;
    const chatFree = (id: string) => { const s = this.sessions.get(id); return !s || (!this.running(s) && !this.needsYou(s)); };
    const ready = startable(this.queue, chatFree, !!this.writerId);
    if (!ready.length) { this.postQueue(); return; }
    this.queue = this.queue.filter((q) => !ready.includes(q));
    this.saveQueue();
    for (const q of ready) void this.startQueued(q);
    this.postQueue();
    this.postChatList();
  }

  private async startQueued(q: QueuedMessage) {
    if (!this.chats.get(q.chatId)) return;
    const s = this.session(q.chatId);
    if (q.kind === "executePlan") await this.startPlan(s, q.model, q.stageModels, true);
    else if (q.kind === "resume") await this.resumeIn(s, q.mode);
    else await this.startSend(s, q.text, q.attachments, q.model, q.mode);
  }

  /** Start a request in a chat (the caller checked that it may start). */
  private async startSend(s: ChatSession, text: string, attachments: Attachment[], model: GatewayModel, mode: GatewayMode) {
    s.runModel = model;
    s.runMode = mode;
    s.writer = mode === "build";
    if (s.writer) this.writerId = s.chatId;
    s.starting = true;
    let turn: TurnInfo;
    try { turn = await this.beginTurn(s, "send", text); }
    catch (err) { this.releaseWriter(s); throw err; }
    finally { s.starting = false; }
    this.watchRun(s, turn, s.loop.send(text, [...attachments], model, { turnId: turn.id }));
  }

  /** If a request ends without its usual chatEnd (an unexpected error), still close it and free its place. */
  private watchRun(s: ChatSession, turn: TurnInfo, done: Promise<unknown>) {
    void done.then(() => null, (err) => { console.error("Kairo request failed:", err); return err ?? new Error("unknown error"); }).then((err) => {
      if (s.openTurn?.id !== turn.id || s.loop.isBusy) return;
      // chatEnd closes the request and frees its place (the single file-changing place, the queue).
      this.postFrom(s, { type: "busy", busy: false });
      this.postFrom(s, { type: "chatEnd", error: err ? `The request stopped with an error: ${String((err as any)?.message || err).slice(0, 300)}` : "The request ended before Kairo finished it.", resumable: true });
    });
  }

  private planTitle(s: ChatSession): string {
    try { return JSON.parse(s.loop.plan || "{}").title || "the plan"; } catch { return "the plan"; }
  }

  /** Plan files that someone else changed after the plan was worked out. */
  private async planConflicts(s: ChatSession) {
    const since = s.loop.planBasisAt;
    const files = new Set(planFiles(s.loop.plan));
    if (!since || !files.size || !this.history) return [];
    await this.history.settle();
    const records = [...files].flatMap((f) => this.history!.changes.list({ path: f, limit: 300 }));
    return changesByOthers(records, s.chatId, since, this.titleOf, { paths: files });
  }

  /**
   * Carry out the open plan of a chat (the single place that changes files must be free). First:
   * if files the plan relies on were changed since it was worked out, offer to rethink it.
   */
  private async startPlan(s: ChatSession, model: GatewayModel, stageModels?: GatewayModel[], fromQueue = false) {
    s.runModel = model;
    const title = this.planTitle(s);
    const notStarted = (text?: string) => { if (this.isOpen(s)) this.post({ type: "planNotStarted", ...(text ? { text } : {}) }); };
    if (!s.loop.plan) {
      if (fromQueue) this.post({ type: "toast", text: `The queued plan in “${this.titleOf(s.chatId) || "a chat"}” was not started: it is no longer waiting for approval.` });
      else notStarted("There is no plan waiting for approval.");
      return;
    }
    if (this.running(s)) { notStarted("Kairo is still working in this chat."); return; }
    const conflicts = await this.planConflicts(s);
    if (conflicts.length) {
      const pick = await vscode.window.showWarningMessage(`Plan “${title}”: some of its files changed since it was worked out`, { modal: true, detail: planConflictText(conflicts) }, "Rethink", "Run anyway");
      if (!pick) { notStarted("The plan was not started."); return; }
      if (pick === "Rethink") { await this.rethinkPlan(s, conflicts); return; }
    }
    // Something may have started while the question was open.
    if (this.running(s)) { notStarted("Kairo is still working in this chat."); return; }
    if (this.writerBlocked(s.chatId)) {
      this.enqueue({ chatId: s.chatId, kind: "executePlan", text: `Carry out the plan: ${title}`, attachments: [], model, mode: "build", ...(stageModels ? { stageModels } : {}) });
      notStarted("Another chat started changing files first — the plan is queued and starts by itself after it.");
      return;
    }
    // Waiting out a rate limit: the agent shows the plan again with the time it can start.
    if (!s.loop.canExecutePlan) { notStarted(); void s.loop.executePlan(model, stageModels); return; }
    s.runMode = "build";
    s.writer = true;
    this.writerId = s.chatId;
    s.starting = true;
    let turn: TurnInfo;
    try { turn = await this.beginTurn(s, "plan", `Execute plan: ${title}`); }
    catch (err) { this.releaseWriter(s); throw err; }
    finally { s.starting = false; }
    try { this.postFrom(s, { type: "planStarted", plan: JSON.parse(s.loop.plan!) }); } catch { /* unreadable plan: executePlan reports it */ }
    this.watchRun(s, turn, s.loop.executePlan(model, stageModels));
  }

  /** Rethink: reopen the plan and ask Kairo (Plan mode, same chat) to fit it to the changed files. */
  private async rethinkPlan(s: ChatSession, conflicts: ReturnType<typeof changesByOthers>) {
    const result = await s.loop.discussPlan(false, true);
    if (!result.ok) { this.post({ type: "toast", text: result.message }); return; }
    s.loop.restartPlanBasis();
    if (this.isOpen(s)) this.post({ type: "discussPlanResult", ok: true, message: "", implicit: true });
    await this.startSend(s, rethinkMessage(conflicts), [], this.model, "plan");
  }

  private releaseWriter(s: ChatSession) {
    if (s.writer) { s.writer = false; if (this.writerId === s.chatId) this.writerId = null; }
  }

  /**
   * The message cannot start now (this chat is busy, or another chat is changing files): ask where
   * it should go. It waits in the queue and starts by itself.
   */
  private async askQueue(s: ChatSession, text: string, attachments: Attachment[], model: GatewayModel, mode: GatewayMode) {
    const busyHere = this.running(s) || this.queue.some((q) => q.chatId === s.chatId);
    const writer = this.writerId ? this.titleOf(this.writerId) || "another chat" : "";
    const message = busyHere
      ? (this.running(s) ? "Kairo is still working in this chat. Where should this message go?" : "Messages are already waiting in this chat's queue. Where should this one go?")
      : `Another chat (“${writer}”) is changing files. Only one chat changes files at a time, so this Build message waits and starts by itself when that chat finishes.`;
    const detail = busyHere
      ? `“This chat” waits until the current request here (and any message queued before it) is finished, then starts by itself.\n“A new chat” ${mode === "build" && this.writerId ? `waits for “${writer}” to finish changing files, then starts by itself.` : "starts right away in a new chat."}\nQueued messages show above the message box, where you can edit or remove them.`
      : "Queued messages show above the message box, where you can edit or remove them.";
    const here = busyHere ? "This chat" : "Queue in this chat", fresh = busyHere ? "A new chat" : "Queue in a new chat";
    const pick = await vscode.window.showInformationMessage(message, { modal: true, detail }, here, fresh);
    if (!pick) { this.giveBack(text, attachments); return; }
    if (pick === here) { this.enqueue({ chatId: s.chatId, kind: "send", text, attachments, model, mode }); this.post({ type: "toast", text: "Queued — it starts by itself" }); return; }
    const chat = this.chats.createDetached(text);
    this.saveChats();
    if (mode === "build" && this.writerId) {
      this.enqueue({ chatId: chat.id, kind: "send", text, attachments, model, mode });
      this.post({ type: "toast", text: "Queued in a new chat — find it under Chats" });
      return;
    }
    // Reading modes start right away: open the new chat so the answer is in front of the user.
    this.chats.select(chat.id, this.keepChat);
    const ns = this.session(chat.id);
    this.sendChatState();
    await this.startSend(ns, text, attachments, model, mode);
  }

  /** Put a message that was not sent back into the composer. */
  private giveBack(text: string, attachments: Attachment[]) {
    this.post({ type: "composerFill", text });
    for (const a of attachments) this.post({ type: "attachedFile", name: a.name, path: a.path, preview: a.content, selection: !!a.selection, kind: a.kind });
  }

  attachActiveFile() {
    const res = activeEditorAttachment();
    if ("error" in res) void vscode.window.showWarningMessage(res.error);
    else this.post(res);
  }


  /* ---------------- plumbing ---------------- */

  private dsAccountList() {
    try {
      return deepseekAccounts.list().map((a) => ({ label: a.label, role: a.role, paused: a.paused }));
    } catch { return []; }
  }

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
      deepthink: deepseekConnection.thinkingFor(this.chats.current()?.id ?? ""),
      deepseekAccounts: this.dsAccountList(),
    } as any);
    // Multi-account: refresh the account summary whenever any profile pairs.
    const prevOnLogin = deepseekConnection.onLogin;
    deepseekConnection.onLogin = (login, id) => {
      try { prevOnLogin?.(login, id); } catch { /* */ }
      this.dsLinkOnLogin(id);
      try {
        // the main (boss) chat must always carry the boss profile's CURRENT token
        if (deepseekAccounts.get(id)?.role === "boss") {
          deepseekConnection.setLogin(login);
          deepseekConnection.accountId = id;
        }
      } catch { /* */ }
      this.post({ type: "deepseekAccounts", accounts: this.dsAccountList() });
    };
    // Batch 4: finished worker jobs report back into the chat that dispatched them.
    // If that chat is busy the report waits in the queue; either way the boss sees it
    // and can assign the next task, wait, or wrap up.
    setWorkerReportHandler((r) => {
      const head = `WORKER REPORT \u2014 "${r.job.label}" ${r.ok ? "finished" : "did not finish"} (${r.steps} steps, its own account; task: ${r.job.task.slice(0, 220)}${r.job.task.length > 220 ? "\u2026" : ""})`;
      const text = `${head}:\n${r.report}\n\nContinue managing this work: assign the next task (assign_task), wait for other workers, or wrap up if everything is done.`;
      const chatId = r.job.chatId;
      if (!chatId || !this.chats.get(chatId)) {
        this.post({ type: "notice", caption: "Worker report", text });
        return;
      }
      try {
        this.enqueue({ chatId, kind: "send", text, attachments: [], model: this.model, mode: this.mode });
      } catch {
        this.post({ type: "notice", caption: "Worker report", text });
      }
    });
    deepseekConnection.resolveAccountId = () => deepseekConnection.accountId || deepseekAccounts.bossId();
    deepseekConnection.onFallbackNeeded = (sessionId) => {
      try { if (!deepseekConnection.accountId) deepseekConnection.accountId = deepseekAccounts.bossId(); } catch { /* */ }
      this.dsRescueFor(deepseekConnection.accountId, sessionId);
    };
    deepseekAccounts.onFallbackNeeded = (accountId, sessionId) => this.dsRescueFor(accountId, sessionId);
    void this.currentBranch().then((branch) => this.post({ type: "branch", branch }));
  }

  /** Captcha/browser rescue: open the failing account's OWN Chrome profile at its chat. */
  private dsRescueFor(accountId: string | null, sessionId: string | null) {
    const meta = accountId ? deepseekAccounts.get(accountId) : null;
    let accDir = meta?.profilePath || "";
    if (!accDir) {
      accDir = deepseekAccounts.list().find((x) => x.role === "boss" && x.profilePath)?.profilePath
        || deepseekAccounts.list().find((x) => x.profilePath)?.profilePath || "";
    }
    try {
      this.post({ type: "notice", caption: "DeepSeek needs a captcha", text: `Chrome is opening "${meta?.label || accDir || "the linked profile"}" at this chat. Solve the captcha there if one appears — Kairo sends the message through the page and continues automatically. Nothing is lost; the conversation stays here.` });
    } catch { /* */ }
    try {
      const url = sessionId ? `https://chat.deepseek.com/a/chat/s/${sessionId}` : "https://chat.deepseek.com/";
      if (accDir) openChromeProfile(accDir, url, chromeExecutable());
      else void vscode.env.openExternal(vscode.Uri.parse(url));
    } catch { /* */ }
  }

  /* ---------------- Chrome profile link wizard (Batch 3) ---------------- */

  private dsLink: {
    queue: { dir: string; name: string; role: "boss" | "worker" }[];
    i: number;
    current: { dir: string; name: string; role: "boss" | "worker" } | null;
    session: LinkSession;
    progress: string[];
    busy: boolean;
  } | null = null;

  private postDsLinkState() {
    const link = this.dsLink;
    let profiles: { dir: string; name: string }[] = [];
    try { profiles = listChromeProfiles(chromeUserDataDir()); } catch { /* */ }
    this.post({
      type: "dsLinkState",
      profiles,
      linking: !!(link && link.busy),
      busy: !!(link && link.busy),
      progress: link ? link.progress : [],
      current: link?.current?.name ?? null,
    } as any);
  }

  private dsLinkAdvance() {
    const link = this.dsLink;
    if (!link) return;
    if (link.i >= link.queue.length) {
      link.progress.push("All profiles linked \u2713 — done. You can close this panel.");
      link.busy = false;
      deepseekConnection.autoCloseNext = false;
      this.postDsLinkState();
      return;
    }
    const item = link.queue[link.i];
    link.i++;
    const chromePath = chromeExecutable();
    if (!chromePath) {
      link.progress.push("Chrome was not found on this machine — link profiles manually (open each profile, log into DeepSeek, the bridge pairs it).");
      link.busy = false;
      deepseekConnection.autoCloseNext = false;
      this.postDsLinkState();
      return;
    }
    link.current = item;
    link.progress.push(`Opening "${item.name}" (${item.dir}) \u2014 waiting for its DeepSeek login\u2026`);
    deepseekConnection.autoCloseNext = true;
    try {
      openChromeProfile(item.dir, "https://chat.deepseek.com/", chromePath);
    } catch (err: any) {
      link.progress.push(`Could not open ${item.dir}: ${String(err?.message || err)}`);
    }
    setTimeout(() => {
      if (this.dsLink === link && link.current === item) {
        link.progress.push(`Still waiting for "${item.name}" \u2014 check that profile is logged into chat.deepseek.com and the Kairo bridge is installed there (reload its DeepSeek tab). Use Next to skip.`);
        this.postDsLinkState();
      }
    }, 45000);
    this.postDsLinkState();
  }

  private dsLinkOnLogin(accountId: string) {
    const link = this.dsLink;
    if (!link || !link.current || !accountId) return;
    // Any login heartbeat while this profile's window is open counts as its pairing —
    // including an account linked in an earlier session (re-linking must not hang).
    const hit = accountId;
    const item = link.current;
    link.current = null;
    try {
      deepseekAccounts.relabel(hit, item.name);
      deepseekAccounts.replaceByLabel(item.name, hit);
      deepseekAccounts.setRole(hit, item.role);
        deepseekAccounts.setProfile(hit, item.dir);
    } catch { /* */ }
    link.progress.push(`\u2713 "${item.name}" linked as ${item.role === "boss" ? "Boss" : "Worker"}`);
    this.postDsLinkState();
    setTimeout(() => this.dsLinkAdvance(), 1500);
  }

  private currentBranch(): Promise<string | undefined> {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!cwd) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 3000, windowsHide: true }, (err, stdout) => resolve(err ? undefined : String(stdout).trim() || undefined));
    });
  }

  private saveChats() {
    // A chat working in the background: save its events so far, so a reload can still show them.
    for (const s of this.sessions.values()) {
      const chat = this.chats.get(s.chatId);
      if (s.run && chat && !this.isOpen(s)) chat.pending = { id: s.run.id, from: s.run.from, events: s.run.events };
    }
    void this.chats.save().catch((err: any) => void vscode.window.showErrorMessage(`Could not save chat history: ${err?.message || err}`));
  }

  /**
   * Show the open chat. A chat that worked (or still works) while it was not on screen is sent as
   * its saved transcript plus the events to play back; the webview draws and saves them.
   */
  private sendChatState() {
    const current = this.chats.current();
    const s = this.session(current.id);
    let entries = current.entries;
    let replay: { id: string; events: ToWebview[] } | undefined;
    if (s.run) {
      entries = current.entries.slice(0, s.run.from);
      replay = { id: s.run.id, events: s.run.events };
      delete current.pending; // the live run supersedes what was saved of it
    } else if (current.pending) {
      entries = current.entries.slice(0, current.pending.from);
      replay = { id: current.pending.id, events: current.pending.events };
    }
    this.post({ type: "chatLoaded", id: current.id, entries, turns: this.turnViews(current), turnReviews: current.turnReviews || [], usage: current.usage || emptyUsage(), askTaskComplete: config.historySettings().askTaskComplete, ...(replay ? { replay } : {}), busy: this.running(s) });
    // A finalized plan lives in the chat's agent, not in the transcript: show it again.
    const plan = s.loop.plan;
    if (plan && !s.loop.isBusy) {
      try { this.post({ type: "planReady", plan: JSON.parse(plan), ...(s.loop.hasPausedStage ? { paused: true } : {}), restore: true }); } catch { /* unreadable plan */ }
    }
    this.postChatList();
    this.postQueue();
    this.postChatgptState();
  }

  /** Tell the webview how the ChatGPT connection controls should look right now. */
  postChatgptState() {
    const id = this.chats.current().id;
    this.post({ type: "chatgptState", profileConfigured: !!chatGPTConnection.configured(), connected: chatGPTConnection.isBound(id), connecting: this.chatgptConnecting.has(id) });
  }

  /* ---------------- change history, turns, rewind ---------------- */

  private initHistory(storageUri?: vscode.Uri) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root || !storageUri) return;
    try {
      this.history = new HistoryService(path.join(storageUri.fsPath, "kairo-history"), root, {
        // Tools run inside a chat (see tools/runContext.ts); everything else is about the open chat.
        currentChatId: () => this.ctxChatId(),
        currentTurnId: () => this.sessions.get(this.ctxChatId())?.openTurn?.id,
        previousTurnId: () => { const id = this.ctxChatId(); const open = this.sessions.get(id)?.openTurn?.id; return (this.chats.get(id)?.turns || []).filter((t) => t.id !== open).at(-1)?.id; },
        historyLen: () => { const chat = this.chats.get(this.ctxChatId()); return chat ? this.absLen(chat) : 0; },
        chats: () => this.chats.all(),
        note: (text, undoCp) => { const id = currentRunContext()?.chatId; if (id && this.sessions.has(id)) this.postFrom(this.sessions.get(id)!, { type: "restored", text, undoCp }); else this.post({ type: "restored", text, undoCp }); },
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
      const text = "This request was interrupted (VS Code closed or reloaded before it finished).";
      // Worked in the background: the note goes after the events that were kept for playback.
      if (chat.pending) chat.pending.events.push({ type: "chatEnd", error: text, resumable: true });
      else chat.entries.push({ kind: "error", text, resumable: true });
    }
    if (changed) this.saveChats();
  }

  /** The chat a tool call belongs to, or the open chat outside tool calls. */
  private ctxChatId(): string {
    const id = currentRunContext()?.chatId;
    return id && this.chats.get(id) ? id : this.chats.current().id;
  }

  /** Chat list rows: the saved chats with their state, size, tokens and changed files. */
  private chatSummaries(): ChatSummary[] {
    const filesByChat = new Map<string, Set<string>>();
    if (this.history) {
      for (const r of this.history.changes.list({ source: "ai", limit: 20000 })) {
        if (!r.chatId) continue;
        let set = filesByChat.get(r.chatId);
        if (!set) filesByChat.set(r.chatId, (set = new Set()));
        set.add(r.path);
      }
    }
    return this.chats.list(this.keepChat).map((c) => {
      const chat = this.chats.get(c.id)!;
      const s = this.sessions.get(c.id);
      const queued = this.queue.filter((q) => q.chatId === c.id).length;
      const running = !!s && this.running(s), needs = !!s && this.needsYou(s);
      const live = s ? { running, waiting: needs } : undefined;
      const last = chat.turns?.at(-1);
      const now = liveState({ running, needsYou: needs, queued });
      return {
        ...c,
        ...(now ? { live: now } : {}),
        ...(queued ? { queued } : {}),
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

  private absLen(chat: SavedChat = this.chats.current()) { return (chat.archivedCount || 0) + this.session(chat.id).loop.historyLength; }

  private turnViews(chat: SavedChat) {
    return turnViews(chat.turns || [], (cp) => !!this.history?.isRestorable(cp));
  }

  private postTurns() { this.post({ type: "turns", turns: this.turnViews(this.chats.current()) }); }

  /**
   * System-prompt context of one chat: the carried-over task summary, the archive index, what
   * other chats changed since this chat's last request, and which files a chat is changing now.
   */
  private contextNotes(s: ChatSession): string {
    const chat = this.chats.get(s.chatId);
    if (!chat) return "";
    const parts: string[] = [];
    const map = this.map?.promptSection();
    if (map) parts.push(map);
    if (chat.carryover) parts.push(`# Previous task (carried over)\n${chat.carryover}`);
    const segs = (this.history?.archive.forChat(chat.id) || []).filter((seg) => !seg.removed);
    if (segs.length) parts.push(earlierInChat(segs));
    try {
      const others = this.otherChatChanges(s);
      if (others) parts.push(others);
      const busy = this.busyWriterContext(s);
      if (busy) parts.push(busy);
    } catch (err) { console.error("Kairo chat notes:", err); }
    return parts.join("\n\n");
  }

  /** What other chats changed since this chat's last finished request. */
  private otherChatChanges(s: ChatSession): string {
    const chat = this.chats.get(s.chatId);
    if (!this.history || !chat) return "";
    const lastDone = (chat.turns || []).filter((t) => t.id !== s.openTurn?.id && t.endTs).at(-1);
    if (!lastDone?.endTs) return "";
    const records = this.history.changes.list({ source: "ai_or_restore", limit: 3000 });
    const list = changesByOthers(records, s.chatId, lastDone.endTs, this.titleOf, { onlyChats: true });
    if (!list.length) return "";
    const mine = new Set(this.history.changes.list({ chatId: s.chatId, source: "ai", limit: 3000 }).map((r) => r.path));
    return otherChatsNote(list, mine);
  }

  /** For a reading chat (Plan, Teach) while another chat changes files: which files and why. */
  private busyWriterContext(s: ChatSession): string {
    if (!this.writerId || this.writerId === s.chatId) return "";
    const w = this.sessions.get(this.writerId);
    if (!w) return "";
    const changed = w.openTurn && this.history ? [...new Set(this.history.changes.list({ turnId: w.openTurn.id, source: "ai", limit: 500 }).map((r) => r.path))] : [];
    return busyWriterNote({ title: this.titleOf(w.chatId) || "another chat", task: w.openTurn?.text || "", changed, planned: planFiles(w.loop.plan) }, s.runMode);
  }

  /** Move the oldest requests to the archive when the conversation is too big for the model. */
  private async maybeArchive(s: ChatSession, chat: SavedChat) {
    if (!this.history) return;
    const messages = s.loop.conversationSnapshot().messages;
    const hs = config.historySettings();
    const cut = chooseArchiveCut(messages, hs.keepRequests, archiveThreshold(hs.archiveThreshold, s.lastContextWindow));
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
    s.loop.dropOldest(cut);
    chat.archivedCount = (chat.archivedCount || 0) + cut;
    chat.archivedTurns = to;
    const snap = s.loop.conversationSnapshot();
    this.chats.setConversation(chat.id, snap.messages, snap.imageRefs);
    // Routine (one request sliding out of the window) stays quiet; a bigger move is worth a toast.
    if (to - from >= 1 && this.isOpen(s)) this.post({ type: "toast", text: `Archived ${to - from + 1} earlier requests — Kairo can still look them up` });
  }

  private async beginTurn(s: ChatSession, kind: TurnInfo["kind"], text: string): Promise<TurnInfo> {
    const chat = this.chats.get(s.chatId);
    if (!chat) throw new Error("That chat no longer exists.");
    s.loop.normalizeHistory();
    if (s.runModel !== "CHATGPT") {
      try { await this.maybeArchive(s, chat); } catch (err) { console.error("Kairo archive:", err); }
      this.backfillSummaries(chat.id);
    }
    const turns = (chat.turns ||= []);
    const turn: TurnInfo = { id: randomUUID(), n: (turns.at(-1)?.n ?? chat.archivedTurns ?? 0) + 1, text: text.slice(0, 2000), kind, ts: Date.now(), histStart: this.absLen(chat), usage: emptyTurnUsage() };
    if (this.history) {
      try {
        await this.history.ready;
        await this.history.settle();
        turn.cpBefore = this.history.changes.checkpoint({ chatId: chat.id, turnId: turn.id, phase: "before", label: text.replace(/\s+/g, " ").slice(0, 80) || "Request", historyLen: turn.histStart }).id;
        // File changes are credited to the one chat that may change files (reading chats change none).
        if (s.writer) this.history.changes.setContext({ chatId: chat.id, turnId: turn.id, task: text });
      } catch (err) { console.error("Kairo checkpoint:", err); }
    }
    turns.push(turn);
    s.openTurn = turn;
    if (chat.title === "New conversation" && text.trim()) chat.title = text.replace(/^Continue: /, "").replace(/\s+/g, " ").trim().slice(0, 80);
    // Keep this request's events for playback (continuing unshown events of an earlier run).
    const runId = randomUUID();
    if (chat.pending) { s.run = { id: runId, from: chat.pending.from, events: chat.pending.events, inherited: true }; delete chat.pending; }
    else s.run = { id: runId, from: chat.entries.length, events: [] };
    this.postFrom(s, { type: "runStart", runId });
    this.postChatList();
    return turn;
  }

  /** chatEnd of a chat's request: record the "after" restore point and tell the webview. */
  private async finishTurn(s: ChatSession, error?: string, stopped = false) {
    const turn = s.openTurn;
    if (!turn) return;
    s.openTurn = null;
    // Let the agent post what follows its chatEnd (a draft plan, busy off) into this run first.
    await new Promise((r) => setTimeout(r, 0));
    const chat = this.chats.get(s.chatId);
    if (!chat) { this.endRun(s); this.releaseWriter(s); this.pumpQueue(); return; }
    s.loop.normalizeHistory();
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
      if (s.writer) this.history.changes.setContext(null);
    }
    const snap = s.loop.conversationSnapshot();
    this.chats.setConversation(chat.id, snap.messages, snap.imageRefs);
    if (s.runModel !== "CHATGPT") this.preSummarize(snap.messages, s);
    // Teach mode is a conversation, not a task: no "Task done?" after every explanation.
    const askComplete = config.historySettings().askTaskComplete && !error && turn.kind === "send" && !s.loop.awaitingPlanDecision && s.runMode !== "teach";
    this.postFrom(s, { type: "turnEnd", turnId: turn.id, files: turn.files || 0, failed: !!error, askComplete: askComplete && !stopped, ...(turn.usage?.requests ? { usage: turn.usage } : {}) });
    this.endRun(s);
    this.releaseWriter(s);
    this.saveChats();
    if (this.isOpen(s)) this.postTurns();
    else if (this.view) this.post({ type: "toast", text: `${stopped ? "Stopped" : error ? "Ended with a problem" : "Finished"} in the background: “${chat.title.slice(0, 50)}”` });
    this.postChatList();
    this.pumpQueue();
    if (++this.turnsSincePrune >= 10) { this.turnsSincePrune = 0; void this.prune(); }
  }

  /** The request is over. Off screen, its events stay with the chat until it is opened. */
  private endRun(s: ChatSession) {
    const run = s.run;
    if (!run) return;
    s.run = null;
    const chat = this.chats.get(s.chatId);
    if (chat && !this.isOpen(s)) chat.pending = { id: run.id, from: run.from, events: run.events };
  }

  /**
   * Start summarizing the request(s) the next request will move out of the word-for-word window,
   * so their summaries are ready when they are archived.
   */
  private preSummarize(messages: ChatMessage[], s: ChatSession) {
    try {
      const hs = config.historySettings();
      const cut = chooseArchiveCut(messages, hs.keepRequests, archiveThreshold(hs.archiveThreshold, s.lastContextWindow));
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

  /**
   * The open chat must be idle. Putting files back also waits while another chat is changing files
   * (it would write over that chat's work in progress).
   */
  private guardIdle(action: string, files = true): boolean {
    const s = this.cur;
    if (this.running(s)) { void vscode.window.showWarningMessage(`Stop the current task before ${action}.`); return false; }
    if (s.loop.hasPausedStage) { void vscode.window.showWarningMessage(`Resume or discuss the paused plan before ${action}.`); return false; }
    if (files && this.writerBlocked(s.chatId)) { void vscode.window.showWarningMessage(`Another chat (“${this.titleOf(this.writerId!) || "another chat"}”) is changing files right now. Wait until it finishes before ${action}.`); return false; }
    return true;
  }

  /** Rewind to before/after a request: chat, files, or both. Your own edits are never replaced silently. */
  private async rewind(turnId: string, point: RewindPoint, mode: RewindMode) {
    if (!this.guardIdle("rewinding", mode !== "chat")) return;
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
    const loop = this.session(chat.id).loop;
    const snap = loop.conversationSnapshot();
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
    loop.restoreConversation(messages, snap.imageRefs);
    this.chats.setConversation(chat.id, messages, snap.imageRefs);
    chat.turns = (chat.turns || []).filter((t) => (point === "before" ? t.n < turn.n : t.n <= turn.n));
    const retained = new Set(chat.turns.map((t) => t.id));
    chat.turnReviews = (chat.turnReviews || []).filter((r) => retained.has(r.turnId));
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
    const s = this.cur;
    if (s.loop.awaitingPlanDecision) { this.post({ type: "toast", text: "Answer the plan question first" }); return; }
    if (s.loop.hasPausedStage) { this.post({ type: "toast", text: "Use Resume on the paused plan" }); return; }
    if (this.running(s)) { this.post({ type: "toast", text: "Kairo is still working" }); return; }
    if (!vscode.workspace.workspaceFolders?.length) { this.post({ type: "toast", text: "Open a workspace folder first" }); return; }
    const mode = this.mode;
    if (mode === "build" && this.writerBlocked(s.chatId)) {
      const pick = await vscode.window.showInformationMessage(`Another chat (“${this.titleOf(this.writerId!) || "another chat"}”) is changing files. Only one chat changes files at a time.`, { modal: true, detail: "Queue Continue: it starts by itself when that chat finishes." }, "Queue Continue");
      if (pick) this.enqueue({ chatId: s.chatId, kind: "resume", text: "Continue", attachments: [], model: this.model, mode });
      return;
    }
    await this.resumeIn(s, mode);
  }

  /** Continue a chat's last request (the caller checked that it may start). */
  private async resumeIn(s: ChatSession, mode: GatewayMode) {
    const chat = this.chats.get(s.chatId);
    const last = (chat?.turns || []).filter((t) => t.kind !== "plan").at(-1);
    if (!chat || !last) { if (this.isOpen(s)) this.post({ type: "toast", text: "Nothing to continue" }); return; }
    s.loop.normalizeHistory();
    // Interrupted before anything was saved (VS Code closed mid-request): send the request again.
    const nothingSaved = this.absLen(chat) <= last.histStart;
    const original = last.kind === "resume" ? last.text.replace(/^Continue: /, "") : last.text;
    s.runModel = this.model;
    s.runMode = mode;
    s.writer = mode === "build";
    if (s.writer) this.writerId = s.chatId;
    s.starting = true;
    let turn: TurnInfo;
    try { turn = await this.beginTurn(s, "resume", `Continue: ${original}`); }
    catch (err) { this.releaseWriter(s); throw err; }
    finally { s.starting = false; }
    this.postFrom(s, { type: "resumeStart", turnId: turn.id, text: original.replace(/\s+/g, " ").slice(0, 140) });
    // Hand the next attempt the stopped one's working notes, actions and error (see agent/handover.ts).
    const handover = nothingSaved ? "" : buildHandover(handoverFromEntries(chat.entries || []));
    this.watchRun(s, turn, s.loop.send(nothingSaved ? original : "", [], this.model, { turnId: turn.id, resume: true, ...(handover ? { handover } : {}) }));
  }

  /** "Task done": mark this chat complete and continue in a new chat that carries a summary. */
  private async completeTask() {
    if (!this.guardIdle("starting a new task", false)) return;
    const chat = this.chats.current();
    if (!chat.messages.length && !chat.entries.length) return;
    chat.completedAt = Date.now();
    const files = this.history ? [...new Set(this.history.changes.list({ chatId: chat.id, source: "ai", limit: 2000 }).map((r) => r.path))] : [];
    const archived = (this.history?.archive.forChat(chat.id) || []).filter((s) => !s.removed).map((s) => s.summary);
    const carryover = buildCarryover(chat.title, chat.messages, archived, files, chat.id);
    const old = this.sessions.get(chat.id);
    if (old && !this.queue.some((q) => q.chatId === chat.id)) { old.loop.dispose(); this.sessions.delete(chat.id); }
    const next = this.chats.create(this.keepChat);
    next.carryover = carryover;
    next.entries = [{ kind: "carryover", title: chat.title, summary: carryover }];
    this.session(next.id);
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

  /** Straight to the webview (about the open chat or the whole window). A chat's agent posts through postFrom. */
  post(msg: ToWebview) {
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
        this.post({ type: "planCleared" });
        this.sendChatState();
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
        const s = this.cur;
        const text = String(msg.text ?? "");
        const attachments = [...(msg.attachments || [])];
        if (isGatewayModel(msg.model)) this.model = msg.model;
        // Typing "finalize" / "finalize the plan" does what the Finalize Plan button does.
        if (s.loop.hasDraft && !s.loop.isBusy && isFinalizeCommand(text)) {
          this.post({ type: "finalizeFromChat" });
          void s.loop.finalizePlan(this.model);
          break;
        }
        // A plan waiting for a choice must be answered on its card (Finalize, Keep discussing, Approve…).
        if (s.loop.awaitingPlanDecision && !this.running(s)) { this.postFrom(s, { type: "chatEnd", error: "Please choose an option on the plan first (Finalize, Keep discussing, or Approve)." }); return; }
        if (!vscode.workspace.workspaceFolders?.length) { this.postFrom(s, { type: "chatEnd", error: "Open a workspace folder first." }); return; }
        const mode = this.mode;
        // Busy here, or a Build message while another chat changes files: it waits in the queue.
        if (this.running(s) || this.queue.some((q) => q.chatId === s.chatId) || (mode === "build" && this.writerBlocked(s.chatId))) {
          await this.askQueue(s, text, attachments, this.model, mode);
          break;
        }
        await this.startSend(s, text, attachments, this.model, mode);
        break;
      }
      case "queueRemove": {
        const before = this.queue.length;
        this.queue = this.queue.filter((q) => q.id !== msg.id);
        if (this.queue.length !== before) { this.saveQueue(); this.post({ type: "toast", text: "Removed from the queue" }); }
        this.postQueue();
        this.postChatList();
        break;
      }
      case "queueEdit": {
        // Editing takes the message out of the queue and puts it back in the message box.
        const item = this.queue.find((q) => q.id === msg.id);
        if (!item) break;
        this.queue = this.queue.filter((q) => q.id !== msg.id);
        this.saveQueue();
        if (item.chatId !== this.chats.current().id && this.chats.get(item.chatId)) { this.chats.select(item.chatId, this.keepChat); this.sendChatState(); }
        this.postQueue();
        this.postChatList();
        if (item.kind === "send") this.giveBack(item.text, item.attachments);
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
      case "chatgptProfile": await vscode.commands.executeCommand("kairo.connectChatGPT"); break;
      case "chatgptConnect":
      case "chatgptFresh": {
        const s=this.cur;if(this.running(s)||this.chatgptConnecting.has(s.chatId)){this.post({type:"toast",text:"Wait for this Kairo chat to finish first."});break;}
        if(!chatGPTConnection.configured()){
          const go=await vscode.window.showWarningMessage("First, choose the Chrome profile Kairo should use.",{modal:true,detail:"One-time setup; you can change it later with Kairo: Connect ChatGPT Chrome profile."},"Choose profile");
          if(go!=="Choose profile")break;
          await vscode.commands.executeCommand("kairo.connectChatGPT");
          if(!chatGPTConnection.configured())break;
        }
        if(msg.type==="chatgptFresh"){
          const choice=await vscode.window.showWarningMessage("Start a fresh ChatGPT conversation for this Kairo chat?",{modal:true,detail:"First inspect the old ChatGPT conversation for any uncertain send. The old chat and its drafts are not deleted. Kairo will send a short connection-check message to the new chat."},"I checked — start fresh");
          if(choice!=="I checked — start fresh")break;
        }
        if(this.chatgptConnecting.has(s.chatId))break;
        this.chatgptConnecting.add(s.chatId);
        const controller=new AbortController();this.chatgptAborts.set(s.chatId,controller);this.postChatgptState();
        this.postFrom(s,{type:"notice",caption:"ChatGPT connection",text:msg.type==="chatgptFresh"?"Opening a new ChatGPT chat and sending a short connection check…":"Connecting this Kairo chat to its ChatGPT conversation…"});
        try{
          // Persist the empty Kairo chat before any seed can be sent, so its
          // conversation link is not orphaned by New chat or a restart.
          const chat=this.chats.get(s.chatId);if(!chat)throw Error("This Kairo chat no longer exists. Nothing was sent.");
          chat.chatgptLinked=true;await this.chats.save();this.postChatList();
          const result=await chatGPTConnection.control(s.chatId,msg.type==="chatgptFresh"?"fresh":"connect",controller.signal);
          if(result.status==="uncertain"){
            const response=await vscode.window.showWarningMessage("A previous ChatGPT send may have occurred.",{modal:true,detail:result.pathKnown?"The saved chat was opened in Chrome. Inspect it for the message and reply before allowing another send. Nothing will be resent automatically.":"The previous chat URL could not be recovered. Inspect ChatGPT history; use Start fresh only after checking. Nothing will be resent automatically."},...(result.pathKnown?["I checked the chat"]:[]));
            if(response==="I checked the chat")await chatGPTConnection.control(s.chatId,"ack");
            else break;
          }
          this.postFrom(s,{type:"notice",caption:"ChatGPT connected",text:"This Kairo chat is linked to its own ChatGPT conversation and saved Chrome profile."});
        }catch(e:any){
          if(e?.code==="CANCELLED")void vscode.window.showInformationMessage("ChatGPT connection stopped. If a message was already sent to Chrome, inspect that ChatGPT chat before connecting again.");
          else void vscode.window.showErrorMessage(`ChatGPT connection: ${String(e?.message||e)}`);
        }
        finally{this.chatgptConnecting.delete(s.chatId);this.chatgptAborts.delete(s.chatId);this.postChatgptState();}
        break;
      }
      case "chatgptStop": {
        const c=this.chatgptAborts.get(this.cur.chatId);
        if(c){c.abort();this.post({type:"toast",text:"Stopping the ChatGPT connection attempt…"});}
        break;
      }
      case "stop": this.cur.loop.stop(); break;
      case "newChat": this.newChat(); break;
      case "listChats": this.postChatList(); break;
      case "openChat": {
        // Never blocked: a chat that is working keeps working in the background.
        if (msg.id === this.chats.current().id) { this.sendChatState(); break; }
        const selected = this.chats.select(msg.id, this.keepChat);
        if (!selected) { void vscode.window.showErrorMessage("That chat could not be found."); break; }
        this.session(selected.id);
        this.sendChatState();
        this.saveChats();
        this.dropIdleSessions();
        break;
      }
      case "deleteChat": {
        const s = this.sessions.get(msg.id);
        if (s && (this.running(s) || s.loop.hasPausedStage)) { void vscode.window.showWarningMessage("That chat is still working (or has a paused plan). Open it and stop it first, then delete it."); break; }
        const selected = this.chats.list(this.keepChat).find((c) => c.id === msg.id);
        if (!selected) break;
        const queued = this.queue.filter((q) => q.chatId === msg.id).length;
        const answer = await vscode.window.showWarningMessage(`Delete “${selected.title}”? This cannot be undone.`, { modal: true, ...(queued ? { detail: `Its ${queued} queued message${queued === 1 ? "" : "s"} will be removed too.` } : {}) }, "Delete");
        if (answer !== "Delete") break;
        this.queue = this.queue.filter((q) => q.chatId !== msg.id);
        this.saveQueue();
        if (s) { s.loop.dispose(); this.sessions.delete(msg.id); }
        this.chats.delete(msg.id);
        void this.history?.archive.deleteChat(msg.id);
        this.session(this.chats.current().id);
        this.sendChatState();
        this.saveChats();
        break;
      }
      case "setModel":
        if (!isGatewayModel(msg.model)) break;
        this.model = msg.model;
        if (msg.model === "CHATGPT") this.post({ type: "notice", caption: "Experimental ChatGPT", text: "Requests, instructions and selected content go to ChatGPT through your chosen Chrome tab. Tool permissions still apply. Use Chrome profile for one-time pairing, then Connect / refresh ChatGPT for this chat. No automatic model fallback." });
        if (msg.model === "META") this.post({ type: "notice", caption: "Experimental Meta AI", text: "Requests, instructions and recent tool results are sent to Meta over WhatsApp. Older context may be omitted and WhatsApp history may be unrelated. Avoid secrets. Reviews and staged execution are unavailable; free API is not used as a fallback." });
        if (msg.model === "DEEPSEEK") this.post({ type: "notice", caption: "Experimental DeepSeek", text: "Requests, instructions and tool results are sent to DeepSeek's web service with your account. Use the DeepThink toggle to control reasoning per request. Set up once with the command “Kairo: Set DeepSeek login”. No automatic model fallback." });
        await config.saveDefaultModel(msg.model).catch(() => undefined);
        this.post({ type: "model", model: this.model });
        break;
      case "deepseekThink":
        deepseekConnection.setThinking(s.chatId, !!msg.enabled);
        this.post({ type: "notice", caption: `DeepThink ${msg.enabled ? "on" : "off"}`, text: `DeepSeek DeepThink is ${msg.enabled ? "on for this chat" : "off for this chat"}. It applies to your next requests in this chat.` });
        break;
      case "dsLinkGet":
        this.postDsLinkState();
        break;
      case "dsLinkStart": {
        const selections = Array.isArray(msg.selections) ? msg.selections : [];
        const queue = selections
          .filter((x: any) => x && typeof x.dir === "string" && (x.role === "boss" || x.role === "worker"))
          .map((x: any) => ({ dir: String(x.dir), name: String(x.name || x.dir), role: x.role as "boss" | "worker" }));
        if (!queue.length) { this.post({ type: "notice", caption: "Link profiles", text: "Pick at least one profile to link." }); break; }
        // Boss first so the main account lands before the workers.
        queue.sort((a: any, b: any) => (a.role === "boss" ? -1 : 0) - (b.role === "boss" ? -1 : 0));
        this.dsLink = {
          queue, i: 0, current: null,
          session: new LinkSession(deepseekAccounts.list().map((a) => a.id)),
          progress: [`Linking ${queue.length} profile(s) \u2014 keep other Chrome windows closed so the right one pairs.`],
          busy: true,
        };
        deepseekConnection.ensureListening();
        this.dsLinkAdvance();
        break;
      }
      case "dsLinkNext": {
        const link = this.dsLink;
        if (!link) break;
        if (link.current) link.progress.push(`Skipped waiting for "${link.current.name}" \u2014 tap Next after it links (or re-open it).`);
        link.current = null;
        this.dsLinkAdvance();
        break;
      }
      case "dsLinkToken": {
        const raw = String(msg.token || "").trim();
        const role: "boss" | "worker" = msg.role === "boss" ? "boss" : "worker";
        if (!raw) break;
        try {
          let parsed: any = {};
          if (raw.startsWith("{")) parsed = JSON.parse(raw);
          else parsed = { token: raw };
          const token = typeof parsed.token === "string" ? parsed.token
            : typeof parsed.userToken === "string" ? parsed.userToken
            : typeof parsed.store?.userToken === "string" ? parsed.store.userToken : "";
          if (!token) throw new Error("missing token");
          const login = {
            token,
            deviceId: String(parsed.deviceId ?? parsed.xDeviceId ?? ""),
            hifLeim: String(parsed.hifLeim ?? parsed.xHifLeim ?? ""),
            shumeiDeviceId: String(parsed.shumeiDeviceId ?? ""),
            timezoneOffset: typeof parsed.timezoneOffset === "number" ? parsed.timezoneOffset : undefined,
          };
          const id = deepseekAccounts.upsert(login);
          deepseekAccounts.relabel(id, `Pasted ${role}`);
          deepseekAccounts.replaceByLabel(`Pasted ${role}`, id);
          deepseekAccounts.setRole(id, role);
          if (!deepseekConnection.accountId) {
            deepseekConnection.setLogin(login);
            deepseekConnection.accountId = id;
          }
          this.post({ type: "notice", caption: "Account linked", text: `Token accepted \u2014 linked as ${role === "boss" ? "Boss" : "Worker"}. The bridge in that Chrome profile keeps it fresh automatically.` });
          this.post({ type: "deepseekAccounts", accounts: this.dsAccountList() });
        } catch {
          this.post({ type: "notice", caption: "Token not accepted", text: "Open the Kairo bridge popup in that profile, press Copy token, and paste the whole value here (the login JSON also works)." });
        }
        break;
      }
      case "dsLinkStop": {
        if (this.dsLink) this.dsLink.progress.push("Stopped.");
        this.dsLink = null;
        deepseekConnection.autoCloseNext = false;
        this.postDsLinkState();
        break;
      }
      case "deepseekConnect":
        if (deepseekConnection.isConnecting()) {
          deepseekConnection.stopConnect();
          this.post({ type: "notice", caption: "DeepSeek connect", text: "Stopped waiting for Chrome. You can try again, or use the command “Kairo: Set DeepSeek login” to paste the login manually." });
          break;
        }
        deepseekConnection.startConnect((stx) => {
          if (stx.type === "listening") this.post({ type: "notice", caption: "Connecting to DeepSeek", text: "Chrome is opening. Log in to chat.deepseek.com there (the DeepSeek bridge 0.3 sends the login over automatically). This panel will say connected — then you can close Chrome." });
          if (stx.type === "connected") this.post({ type: "notice", caption: "DeepSeek connected ✓", text: "Login received from Chrome. You can close Chrome now — Kairo talks to DeepSeek directly." });
          if (stx.type === "error") this.post({ type: "notice", caption: "DeepSeek connect", text: `Could not listen for the login (${stx.message}). Use the command “Kairo: Set DeepSeek login” instead.` });
        });
        try { await vscode.env.openExternal(vscode.Uri.parse("https://chat.deepseek.com/")); } catch { /* */ }
        break;
      case "setMode": {
        if (!GATEWAY_MODES.includes(msg.mode)) break;
        this.mode = msg.mode;
        this.post({ type: "state", mode: this.mode });
        // A running request keeps the mode it started with; the switch is pointed out to the model next time.
        if (this.running(this.cur)) this.post({ type: "toast", text: `${msg.mode[0].toUpperCase()}${msg.mode.slice(1)} mode applies from your next message — Kairo is finishing the current one` });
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
      case "stopCommand": {
        this.cur.loop.stopCommand(msg.callId);
        break;
      }
      case "approve": {
        const s = this.cur;
        const scope = msg.scope === "session" ? "session" : msg.scope === "project" ? "project" : "once";
        const feedback = typeof msg.feedback === "string" ? msg.feedback.trim().slice(0, 6000) : undefined;
        s.loop.approve(msg.callId, msg.approved, scope, feedback);
        this.keepUserAction(s, { kind: "approve", callId: msg.callId, approved: msg.approved, scope, ...(feedback ? { feedback } : {}) });
        break;
      }
      case "answer": {
        const s = this.cur;
        const answer = String(msg.answer ?? "");
        s.loop.answer(msg.callId, answer);
        this.keepUserAction(s, { kind: "answer", callId: msg.callId, answer });
        break;
      }
      case "planDecision": {
        const s = this.cur;
        s.loop.decidePlan(msg.callId, msg.approved, msg.feedback);
        this.keepUserAction(s, { kind: "planDecision", callId: msg.callId, approved: msg.approved, ...(msg.feedback ? { feedback: msg.feedback } : {}) });
        break;
      }
      case "review": if (typeof msg.callId === "string") void this.cur.loop.review(msg.callId); break;
      case "holdApproval": if (typeof msg.callId === "string") this.cur.loop.holdApproval(msg.callId); break;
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
      case "persistHistory": {
        const chat = this.chats.get(msg.id);
        if (!chat || !Array.isArray(msg.entries)) break;
        this.chats.setEntries(msg.id, msg.entries);
        // Where the running request starts in the transcript (for playing it back later).
        const s = this.sessions.get(msg.id);
        if (s?.run && !s.run.inherited && msg.runFrom?.runId === s.run.id) s.run.from = Math.max(0, Math.min(msg.runFrom.index, msg.entries.length));
        // Events played back are now drawn and saved as normal transcript entries.
        if (msg.replayed && chat.pending?.id === msg.replayed) delete chat.pending;
        this.saveChats();
        break;
      }
      case "discussPlan": {
        const s = this.cur;
        const result = await s.loop.discussPlan(msg.keepChanges === true);
        if (result.ok) { const snap = s.loop.conversationSnapshot(); this.chats.setConversation(s.chatId, snap.messages, snap.imageRefs); this.saveChats(); }
        this.post({ type: "discussPlanResult", ...result });
        this.scheduleChatList();
        this.pumpQueue();
        break;
      }
      case "revisePlan": {
        // "Tell Kairo…" on the plan card / stage plan screen: reopen the plan with its current
        // content and send the user's instruction straight away, so Kairo revises the plan in one
        // go and shows the complete revised draft again (no Keep discussing step first).
        const s = this.cur;
        const text = String(msg.text ?? "").trim().slice(0, 8000);
        if (!text) break;
        if (this.running(s)) { this.post({ type: "toast", text: "Kairo is still working in this chat. Wait until it stops." }); break; }
        if (!vscode.workspace.workspaceFolders?.length) { this.post({ type: "toast", text: "Open a workspace folder first." }); break; }
        const result = await s.loop.discussPlan(false, true);
        if (!result.ok) { this.post({ type: "toast", text: result.message }); break; }
        this.post({ type: "discussPlanResult", ok: true, message: "", implicit: true });
        await this.startSend(s, text, [], this.model, "plan");
        break;
      }
      case "finalizePlan":
        if (isGatewayModel(msg.model)) this.model = msg.model;
        void this.cur.loop.finalizePlan(this.model);
        break;
      case "executePlan": {
        const s = this.cur;
        if (this.running(s)) { this.post({ type: "planNotStarted", text: "Kairo is still working in this chat." }); break; }
        if (isGatewayModel(msg.model)) this.model = msg.model;
        const stageModels = Array.isArray(msg.stageModels) ? msg.stageModels.filter(isGatewayModel) : undefined;
        if (this.writerBlocked(s.chatId)) {
          const writer = this.titleOf(this.writerId!) || "another chat";
          const pick = await vscode.window.showInformationMessage(`Another chat (“${writer}”) is changing files. Only one chat changes files at a time.`, { modal: true, detail: "Queue the plan: it starts by itself when that chat finishes. Before it starts, Kairo checks whether that chat changed any file the plan relies on, and offers to rethink the plan if it did." }, "Queue the plan");
          if (!pick) { this.post({ type: "planNotStarted" }); break; }
          this.enqueue({ chatId: s.chatId, kind: "executePlan", text: `Carry out the plan: ${this.planTitle(s)}`, attachments: [], model: this.model, mode: "build", ...(stageModels ? { stageModels } : {}) });
          this.post({ type: "planNotStarted", text: "Queued — the plan starts by itself when the other chat finishes." });
          break;
        }
        await this.startPlan(s, this.model, stageModels);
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

