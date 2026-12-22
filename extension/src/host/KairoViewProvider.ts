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
import { deepseekConnection, deepSeekAccountId, DeepSeekConnection } from "../gateway/deepseek";
import { deepseekAccounts } from "../gateway/deepseek-accounts";
import { deepseekRotator } from "../gateway/deepseek-rotation";
import { metaThinkingFor } from "../gateway/meta-anon";
import type { DeepSeekAccountView, DeepSeekQueueView } from "../shared/protocol";
import { chromeUserDataDir, listChromeProfiles, chromeExecutable, openChromeProfile, LinkSession } from "./chromeProfiles";
import { handoverDigest, toolNameMap } from "../gateway/deepseek";
import { acceptsLink } from "./linkNonce";
import { isFinalizeCommand } from "../agent/plan";
import { AgentLoop } from "../agent/loop";
import { routeMessage } from "./messageRouter";
import { ChatSession, LIST_EVENTS, QUEUE_KEY, RISKY_SWITCH } from "./chatSession";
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

  /**
   * "Wrap up this chat": close the current conversation the way a person would — write down what
   * happened and start the next one with that record in front of it. Rotating accounts made this a
   * necessity rather than a nicety: every profile's DeepSeek chat starts cold, and a long thread
   * eventually ends in DeepSeek's own "length limit reached, start a new chat".
   */
  wrapUpChat() {
    const chat = this.chats.current();
    const messages = (chat?.messages || []) as any[];
    if (!messages.length) {
      this.post({ type: "toast", text: "Nothing to wrap up yet — this chat has no conversation." });
      return;
    }
    let digest = "";
    try { digest = handoverDigest(messages, toolNameMap(messages)); } catch { digest = ""; }
    if (!digest) {
      this.post({ type: "toast", text: "Could not build the summary; the chat was left as it is." });
      return;
    }
    const title = `Continued: ${chat.title}`.slice(0, 80);
    const next = this.chats.createDetached(title);
    // The record is the new chat's first message, so the very next request already carries it —
    // no extra model call, and nothing runs until the user speaks.
    next.messages = [{
      role: "user",
      content: `${digest}\n\nThis chat continues the task above. Do not restart it: pick up from the record, read a file only when you need its exact text, and keep going.`,
    } as any];
    next.entries = [{ kind: "note", text: "Carried over from the previous chat — the summary above is in Kairo's memory for this chat." } as any];
    this.chats.select(next.id, this.keepChat);
    this.session(next.id);
    this.sendChatState();
    this.saveChats();
    this.dropIdleSessions();
    this.post({ type: "toast", text: "Wrapped up — the new chat starts knowing what was done." });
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

  /**
   * The profile panel model: one row per linked Chrome profile, with the status that
   * decides what the panel offers (Solved button for a captcha, token box for a dead
   * login, a countdown while the profile rests).
   */
  private dsRotatorUnsub?: () => void;
  /** Accounts already announced as parked, so the notice appears once each. */
  private dsParkedSeen = new Set<string>();

  private dsAccountList(): DeepSeekAccountView[] {
    try {
      const snap = deepseekRotator.snapshot();
      const now = Date.now();
      return snap.map((a) => {
        const secs = (until: number) => Math.max(1, Math.round((until - now) / 1000));
        if (a.blocked === "captcha") {
          return { id: a.accountId, label: a.label, status: "captcha" as const,
            detail: "Captcha in this profile — open it, solve it, then tap Solved." };
        }
        if (a.blocked === "token") {
          return { id: a.accountId, label: a.label, status: "token" as const,
            detail: "Login invalidated — open this profile, log in again, copy the token, then Add." };
        }
        if (a.paused) {
          return { id: a.accountId, label: a.label, status: "paused" as const,
            detail: a.reason ? `Paused (${a.reason})` : "Paused" };
        }
        if (a.coolingUntil > now) {
          return { id: a.accountId, label: a.label, status: "resting" as const,
            detail: `Resting — free in ${secs(a.coolingUntil)}s`, until: a.coolingUntil };
        }
        return { id: a.accountId, label: a.label, status: "ready" as const, detail: "Ready" };
      });
    } catch { return []; }
  }

  private dsQueueView(): DeepSeekQueueView | null {
    try {
      const q = deepseekRotator.queue;
      if (!q) return null;
      return { waiting: Math.max(0, Date.now() - q.since), until: q.until };
    } catch { return null; }
  }

  /** Push the profile panel (accounts + any queued turn) to the webview. */
  dsPostAccounts(): void {
    this.post({ type: "deepseekAccounts", accounts: this.dsAccountList(), queue: this.dsQueueView() });
  }

  /** The user solved the captcha in that profile: put it straight back in the queue. */
  dsMarkSolved(accountId: string): void {
    if (!accountId) return;
    try {
      deepseekRotator.unblock(accountId);
      const a = deepseekAccounts.get(accountId);
      this.post({ type: "notice", caption: "Profile back in the queue",
        text: `“${a?.label || accountId}” rejoined the rotation. New requests can use it again.` });
    } catch { /* */ }
    this.dsPostAccounts();
  }

  /**
   * A fresh token was pasted for a profile whose login died. It is TESTED before the
   * profile rejoins, so a bad paste cannot poison the rotation.
   */
  /**
   * A token pasted during the link wizard. Tested exactly like a panel paste — the wizard
   * used to accept whatever it was given and say "Token accepted", so a dead token entered
   * the ring and only failed later, mid-run, as a parked profile.
   */
  async dsLinkTokenPasted(login: {
    token: string; deviceId: string; hifLeim: string; shumeiDeviceId: string; timezoneOffset?: number;
  }): Promise<void> {
    if (!login.token) return;
    const probe = new DeepSeekConnection();
    try {
      probe.setLogin(login);
      const verdict = await probe.checkLogin();
      if (!verdict.ok) {
        this.post({ type: "notice", caption: "Token not accepted",
          text: `That token did not work: ${verdict.error || "rejected"}. Open the Kairo bridge popup in that Chrome profile, press Copy token, and paste the whole value here (the login JSON also works).` });
        return;
      }
    } finally {
      probe.dispose();
    }
    const id = deepseekAccounts.upsert(login);
    deepseekAccounts.relabel(id, "Pasted account");
    deepseekAccounts.replaceByLabel("Pasted account", id);
    if (!deepseekConnection.accountId) {
      deepseekConnection.setLogin(login);
      deepseekConnection.accountId = id;
    }
    this.post({ type: "notice", caption: "Account linked",
      text: "Token checked and accepted — account linked. The bridge in that Chrome profile keeps it fresh automatically." });
    this.post({ type: "deepseekAccounts", accounts: this.dsAccountList() });
  }

  /**
   * A DeepSeek login pasted straight into the model menu — no browser window, no bridge popup
   * chase. Accepts the whole JSON from the bridge's Copy token, or a bare token.
   */
  async dsPasteLogin(raw: string): Promise<void> {
    const text = String(raw || "").trim();
    if (!text) return;
    let parsed: any = {};
    if (text.startsWith("{")) { try { parsed = JSON.parse(text); } catch { parsed = {}; } }
    const token = typeof parsed.token === "string" ? parsed.token
      : typeof parsed.userToken === "string" ? parsed.userToken
      : typeof parsed.store?.userToken === "string" ? parsed.store.userToken
      : text.startsWith("{") ? "" : text;
    if (!token) { this.post({ type: "toast", text: "That is not a DeepSeek login — paste the whole JSON from the bridge's Copy token" }); return; }
    const login = {
      token,
      deviceId: String(parsed.deviceId ?? parsed.xDeviceId ?? ""),
      hifLeim: String(parsed.hifLeim ?? parsed.xHifLeim ?? ""),
      shumeiDeviceId: String(parsed.shumeiDeviceId ?? ""),
      timezoneOffset: typeof parsed.timezoneOffset === "number" ? parsed.timezoneOffset : undefined,
    };
    try {
      deepseekConnection.setLogin(login);
      try { deepseekAccounts.upsert(login); deepseekConnection.accountId = deepSeekAccountId(login); } catch { /* pool optional */ }
      this.post({ type: "toast", text: "DeepSeek login saved" });
    } catch (err: any) {
      this.post({ type: "toast", text: `Could not save that login: ${String(err?.message || err).slice(0, 120)}` });
    }
    this.dsPostAccounts();
  }

  /**
   * Repair one profile's login in place.
   *
   * Accepts the bridge's whole Copy-token JSON or a bare token. A token alone is not a login: the
   * request also carries that profile's x-device-id, and DeepSeek ties the two together, so pasting
   * a token from a profile whose device id differs made a perfectly good token look rejected. The
   * details in the JSON are used when they are there, then the old ones, then none.
   */
  async dsAddToken(accountId: string, rawToken: string): Promise<void> {
    const text = String(rawToken || "").trim();
    if (!accountId || !text) return;
    const info = deepseekAccounts.get(accountId);
    const label = info?.label || accountId;
    let parsed: any = {};
    if (text.startsWith("{")) { try { parsed = JSON.parse(text); } catch { parsed = {}; } }
    const token = (() => {
      if (typeof parsed.token === "string") return parsed.token;
      if (typeof parsed.userToken === "string") return parsed.userToken;
      if (typeof parsed.store?.userToken === "string") return parsed.store.userToken;
      return text.startsWith("{") ? "" : text;
    })().trim();
    if (!token) {
      this.post({ type: "notice", caption: "No token in that", text: "That looks like JSON without a token in it. Use the bridge popup's Copy token button and paste the whole value." });
      return;
    }
    const prev = deepseekAccounts.conn(accountId).currentLogin();
    const pastedDevice = String(parsed.deviceId ?? parsed.xDeviceId ?? "");
    const base = {
      token,
      deviceId: pastedDevice || prev?.deviceId || "",
      hifLeim: String(parsed.hifLeim ?? parsed.xHifLeim ?? "") || prev?.hifLeim || "",
      shumeiDeviceId: String(parsed.shumeiDeviceId ?? "") || prev?.shumeiDeviceId || "",
      timezoneOffset: typeof parsed.timezoneOffset === "number" ? parsed.timezoneOffset : prev?.timezoneOffset,
    };
    // The same token can be tried with a different device fingerprint: a token pasted from another
    // Chrome profile is bound to THAT profile's device id, and sending the old one is what gets it
    // rejected on a token that is perfectly alive.
    const attempts = [base];
    if (base.deviceId) attempts.push({ ...base, deviceId: "" });
    if (pastedDevice && prev?.deviceId && pastedDevice !== prev.deviceId) attempts.push({ ...base, deviceId: prev.deviceId });
    let accepted: typeof base | null = null;
    let lastError = "";
    for (const attempt of attempts) {
      const probe = new DeepSeekConnection();
      try {
        probe.setLogin(attempt);
        const verdict = await probe.checkLogin();
        if (verdict.ok) { accepted = attempt; break; }
        lastError = String(verdict.error || "rejected");
      } catch (err: any) {
        lastError = String(err?.message || err);
      } finally {
        try { probe.dispose(); } catch { /* */ }
      }
    }
    if (!accepted) {
      this.post({
        type: "notice",
        caption: "Token not accepted",
        text: `DeepSeek rejected that token for “${label}”${attempts.length > 1 ? " (tried it with and without the profile's device id)" : ""}: ${lastError.slice(0, 240)} ` +
          "One of these will work: leave that Chrome profile open on chat.deepseek.com so its bridge posts a fresh login by itself (it does this every few seconds), or use Link Chrome profiles → Start linking for that profile, which re-reads the login in place.",
      });
      this.dsPostAccounts();
      return;
    }
    try {
      // A repaired login can belong to a DIFFERENT DeepSeek account (that is usually why the old
      // token died). Move the row to that account instead of keeping an id that no longer matches
      // its contents, and keep the profile's label and directory.
      const newId = deepSeekAccountId(accepted);
      if (newId !== accountId) {
        deepseekAccounts.upsert(accepted, { label });
        deepseekAccounts.relabel(newId, label);
        if (info?.profilePath) deepseekAccounts.setProfile(newId, info.profilePath);
        deepseekAccounts.replaceByLabel(label, newId); // drop the row whose id was the old login
        deepseekRotator.unblock(newId);
        if (deepseekConnection.accountId === accountId) deepseekConnection.accountId = newId;
      } else {
        deepseekAccounts.conn(accountId).setLogin(accepted);
        deepseekRotator.unblock(accountId);
      }
      this.post({ type: "notice", caption: "Token accepted", text: `“${label}” is logged in again and back in the queue.` });
    } catch (err: any) {
      this.post({ type: "notice", caption: "Token saved, but not applied", text: `The token passed its check but Kairo could not apply it to “${label}”: ${String(err?.message || err).slice(0, 200)}` });
    }
    this.dsPostAccounts();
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
      metaThink: metaThinkingFor(this.chats.current()?.id ?? ""),
      deepseekAccounts: this.dsAccountList(),
      deepseekQueue: this.dsQueueView(),
    });
    // Multi-account: refresh the account summary whenever any profile pairs.
    const prevOnLogin = deepseekConnection.onLogin;
    deepseekConnection.onLogin = (login, id, meta) => {
      try { prevOnLogin?.(login, id, meta); } catch { /* */ }
      this.dsLinkOnLogin(id, meta?.kairoLink || "");
      try {
        // The main chat keeps using the FIRST registered account until it is re-paired,
        // so a heartbeat from another Chrome profile never flips the active account.
        if (deepseekConnection.accountId === id) {
          deepseekConnection.setLogin(login);
        }
      } catch { /* */ }
      this.post({ type: "deepseekAccounts", accounts: this.dsAccountList() });
    };
    deepseekConnection.resolveAccountId = () => deepseekConnection.accountId || deepseekAccounts.primaryId();
    deepseekConnection.onFallbackNeeded = (sessionId) => {
      try { if (!deepseekConnection.accountId) deepseekConnection.accountId = deepseekAccounts.primaryId(); } catch { /* */ }
      this.dsRescueFor(deepseekConnection.accountId, sessionId);
    };
    deepseekAccounts.onFallbackNeeded = (accountId, sessionId) => this.dsRescueFor(accountId, sessionId);
    // Keep the profile panel live: any rotation state change (rest, park, queue) repaints.
    try { this.dsRotatorUnsub?.(); } catch { /* */ }
    let pending = false;
    this.dsParkedSeen = new Set();
    this.dsRotatorUnsub = deepseekRotator.subscribe(() => {
      // A profile that got parked mid-turn: say so once, and say who took over. The user needs to
      // know a login/captcha is waiting for them, or the rotation silently shrinks.
      try {
        const parked = new Set(deepseekRotator.snapshot().filter((a) => a.blocked).map((a) => a.accountId));
        for (const id of parked) {
          if (this.dsParkedSeen.has(id)) continue;
          this.dsParkedSeen.add(id);
          const a = deepseekRotator.snapshot().find((x) => x.accountId === id)!;
          const others = deepseekRotator.snapshot().filter((x) => !x.blocked && x.accountId !== id).length;
          this.post({
            type: "notice",
            caption: a.blocked === "captcha" ? "Captcha — profile parked" : "Login invalidated — profile parked",
            text: a.blocked === "captcha"
              ? `“${a.label}” hit a captcha, so it is out of the rotation until you fix it: open that Chrome profile, solve the captcha, then tap Solved on its row.${others ? ` The other ${others} profile(s) carry on in the meantime.` : " No other profile is free right now, so Kairo will wait."}`
              : `“${a.label}”'s login was invalidated, so it is out of the rotation until you paste a fresh token on its row (or re-link that profile).${others ? ` The other ${others} profile(s) carry on in the meantime.` : " No other profile is free right now, so Kairo will wait."}`,
          });
        }
        for (const id of [...this.dsParkedSeen]) {
          if (!parked.has(id)) { this.dsParkedSeen.delete(id); }
        }
      } catch { /* the panel still repaints */ }
      if (pending) return;
      pending = true;
      setTimeout(() => { pending = false; try { this.dsPostAccounts(); } catch { /* */ } }, 120);
    });
    void this.currentBranch().then((branch) => this.post({ type: "branch", branch }));
  }

  /** Captcha/browser rescue: open the failing account's OWN Chrome profile at its chat. */
  private dsRescueFor(accountId: string | null, sessionId: string | null) {
    const meta = accountId ? deepseekAccounts.get(accountId) : null;
    let accDir = meta?.profilePath || "";
    if (!accDir) {
      accDir = deepseekAccounts.list().find((x) => x.profilePath)?.profilePath || "";
    }
    try {
      this.post({ type: "notice", caption: "DeepSeek needs a captcha", text: `Chrome is opening "${meta?.label || accDir || "the linked profile"}" at this chat. Solve the captcha there if one appears — Kairo sends the message through the page and continues automatically. Nothing is lost; the conversation stays here.` });
    } catch { /* */ }
    try {
      const url = sessionId ? `https://chat.deepseek.com/a/chat/s/${sessionId}` : "https://chat.deepseek.com/";
      // Returns null (it does not throw) when Chrome cannot be started: do not promise a window.
      if (accDir && !openChromeProfile(accDir, url, chromeExecutable())) {
        void vscode.window.showWarningMessage(`Chrome did not open “${meta?.label || accDir}”. Open ${url} in that profile yourself and solve the captcha there.`);
      }
      else void vscode.env.openExternal(vscode.Uri.parse(url));
    } catch { /* */ }
  }

  /* ---------------- Chrome profile link wizard ---------------- */

  private dsLink: {
    queue: { dir: string; name: string }[];
    i: number;
    current: { dir: string; name: string } | null;
    /** The nonce this step's window carries; only a login echoing it may pair. */
    nonce: string;
    session: LinkSession;
    progress: string[];
    busy: boolean;
    /** account id → the first Chrome profile that paired it in this run. Ten profiles logged into
     *  one DeepSeek account are ONE account: say so instead of printing ten cheerful ticks. */
    paired: Record<string, string>;
    /** profile names that turned out to share an account already used in this run. */
    shared: string[];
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
    });
  }

  /** Repaint the wizard without adding a progress line (a rejected heartbeat is not news). */
  private postDsLinkStateQuiet() {
    try { this.postDsLinkState(); } catch { /* */ }
  }

  private dsLinkAdvance() {
    const link = this.dsLink;
    if (!link) return;
    if (link.i >= link.queue.length) {
      const accounts = Object.keys(link.paired).length;
      const shared = link.shared.length;
      link.progress.push(shared
        ? `All profiles handled \u2713 \u2014 ${link.queue.length} Chrome profile(s), ${accounts} DeepSeek account(s). ${shared} profile(s) shared a login, so the rotation has ${accounts} slot(s), not ${link.queue.length}.`
        : `All profiles linked \u2713 \u2014 ${accounts} DeepSeek account(s) in the rotation. Done; you can close this panel.`);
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
    // Every open profile heartbeats its own login, so "any login that arrives" is not an answer:
    // the profile opened for THIS step is the only one that can see this nonce in its URL.
    link.nonce = randomUUID().replace(/-/g, "").slice(0, 16);
    const linkUrl = `https://chat.deepseek.com/?kairo-link=${link.nonce}`;
    link.progress.push(`Opening "${item.name}" (${item.dir}) \u2014 waiting for its DeepSeek login\u2026`);
    deepseekConnection.autoCloseNext = true;
    try {
      if (!openChromeProfile(item.dir, linkUrl, chromePath)) {
        link.progress.push(`Chrome did not open \u201c${item.name}\u201d. Open chat.deepseek.com in that profile yourself, then press Next once its login is there.`);
      }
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

  private dsLinkOnLogin(accountId: string, kairoLink = "") {
    const link = this.dsLink;
    if (!link || !link.current || !accountId) return;
    // A heartbeat from a profile that was opened for a DIFFERENT step carries another nonce (or
    // none at all). Pairing on it would label the wrong profile and report a "shared login" that
    // does not exist, which is exactly what made ten real accounts look like two.
    if (!acceptsLink(link.nonce, kairoLink)) {
      this.postDsLinkStateQuiet();
      return;
    }
    // Any login heartbeat while this profile's window is open counts as its pairing —
    // including an account linked in an earlier session (re-linking must not hang).
    const hit = accountId;
    const item = link.current;
    link.current = null;
    try {
      deepseekAccounts.relabel(hit, item.name);
      deepseekAccounts.setProfile(hit, item.dir);
    } catch { /* */ }
    const first = link.paired[hit];
    if (!first) {
      link.paired[hit] = item.name;
      link.progress.push(`\u2713 "${item.name}" linked`);
    } else {
      link.shared.push(item.name);
      link.progress.push(`\u2713 "${item.name}" paired \u2014 it uses the same DeepSeek login as "${first}", so it shares that account instead of adding a slot. Log in to a different DeepSeek account inside this Chrome profile to add one.`);
    }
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
      if (point === "before" && original && original.kind === "user") {
        this.post({ type: "composerFill", text: original.text });
        // The transcript keeps a picture's name, never its bytes, so a rewound message comes back
        // without the image. Saying nothing would let the user resend a request that lost it.
        if (original.attachments.some((a) => a.kind === "image")) {
          this.post({ type: "toast", text: "That message had a picture attached. Chats do not store the image itself, so attach it again before sending." });
        }
      }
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
    return routeMessage(this, msg);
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

