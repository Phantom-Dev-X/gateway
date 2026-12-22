/**
 * Everything the extension host and the Kairo webview say to each other, plus the chat/tool
 * types both sides use. This file is the single source of truth: the webview imports it too,
 * so a message type can never drift between the two sides.
 */
import type { GatewayModel } from "./models";
export type { GatewayModel } from "./models";

/** build: changes code · plan: read-only, drafts plans · teach: read-only, explains so the user understands. */
export type GatewayMode = "plan" | "build" | "teach";
export const GATEWAY_MODES: readonly GatewayMode[] = ["build", "plan", "teach"];

export interface GatewayState {
  mode: GatewayMode;
  tokenStats?: unknown;
  groups?: unknown;
  [k: string]: unknown;
}

/* ------------------------------------------------------------------ */
/* Model conversation                                                  */
/* ------------------------------------------------------------------ */

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Provider metadata replayed verbatim (e.g. Gemini 3 thought signatures). */
  extra_content?: unknown;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  model?: string;
}

export interface ToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  };
}

export interface Attachment {
  name: string;
  path?: string;
  content: string;
  selection?: boolean;
  kind?: "text" | "image";
}

/* ------------------------------------------------------------------ */
/* Permissions                                                         */
/* ------------------------------------------------------------------ */

/** Independent auto-approval switches (Settings view). */
export interface Permissions {
  /** read_file / list_files / search_files run without asking. */
  autoReads: boolean;
  /**
   * File edits go ahead without asking. With planFirst on: plans that change files start without
   * waiting. With it off: each file Kairo edits is asked for once per request (Allow / Deny).
   */
  autoEdits: boolean;
  /** Build mode shows a plan (propose_plan) for approval before the first edit. Off by default. */
  planFirst?: boolean;
  /** Terminal commands run without a Run once / Reject card. */
  autoTerminal: boolean;
  /** Risky commands (rm -rf, force push, curl | sh …) always ask, even with auto-approve on. */
  confirmDestructive: boolean;
  /** Build mode: the project's checks (build, type check, lint, tests) run without a card. On by default. */
  autoChecks?: boolean;
  /** Advisory second opinion after Build turns; finalized plans are reviewed before approval. On by default. */
  autoReview?: boolean;
}

export type PermissionKey = keyof Permissions;

/** Text size in percent: `text` scales all of Kairo, `notes` the working-notes text on top of that. */
export interface TextSizes { text: number; notes: number }
export const TEXT_SIZE_MIN = 80;
export const TEXT_SIZE_MAX = 200;
export const DEFAULT_TEXT_SIZES: TextSizes = { text: 100, notes: 100 };
export function clampTextSize(v: unknown, fallback = 100): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(TEXT_SIZE_MAX, Math.max(TEXT_SIZE_MIN, n)) : fallback;
}

export const DEFAULT_PERMISSIONS: Permissions = { autoReads: true, autoEdits: false, autoTerminal: false, confirmDestructive: true, planFirst: false, autoChecks: true, autoReview: false };

/* ------------------------------------------------------------------ */
/* Plans                                                               */
/* ------------------------------------------------------------------ */

/** Build mode: a plan the agent shows before it edits (propose_plan). */
export interface PlanProposal { summary: string; steps: string[]; files: string[]; verification?: string }

/** read = read-only plan (auto), auto = auto-approved by setting, pending = waiting for the user. */
export type PlanCardStatus = "read" | "auto" | "pending" | "approved" | "changes" | "rejected" | "cancelled";

/** Plan mode: overview of findings + draft plan (offer_plan_finalization). */
export interface PlanDraft {
  title: string;
  overview: string;
  findings: string[];
  risks: string[];
  steps: { title: string; detail: string }[];
}

/** Plan mode: the finalized, staged plan (each stage has its own model). */
export interface PlanStage { group: GatewayModel; title: string; summary: string; prompt: string; files: string[] }
export interface StagePlan { title: string; stages: PlanStage[] }
/** One model in a plan stage's order (from the gateway's GET /api/stage-workers). */
export interface StageWorker { displayName: string; provider: string; modelId: string; worker: boolean; ready: boolean }
/** Per group: the Groq workers tried first, then the group's main models that take over. */
export type StageWorkers = Partial<Record<GatewayModel, { workers: StageWorker[]; mains: StageWorker[] }>>;

export type StagePhase = "working" | "editing" | "checking" | "completed" | "waiting" | "review" | "paused" | "finished";

/* ------------------------------------------------------------------ */
/* Saved transcript (what the webview re-renders when a chat reopens)  */
/* ------------------------------------------------------------------ */

export interface PageImage { id: string; dataUrl: string; caption: string }

export type UiHistEntry =
  | { kind: "user"; text: string; attachments: { name: string; selection?: boolean; kind?: "image" | "text" }[]; turnId?: string }
  /** End of a request: the rewind point "after this reply" and its changed-file count. */
  | { kind: "turnEnd"; turnId: string; files: number; usage?: TurnUsage }
  /** "Continue" after a failed, stopped or interrupted request (a rewind point like a user message). */
  | { kind: "resume"; turnId?: string; text: string }
  /** Automatic plan-vs-diff check at the end of a request that followed a plan. */
  | { kind: "selfCheck"; check: SelfCheckView }
  /** Files were restored or reverted; undoCp restores the state before that. */
  | { kind: "restore"; text: string; undoCp?: string }
  /** Summary carried over from the previous (completed) task. */
  | { kind: "carryover"; title: string; summary: string }
  | { kind: "assistant"; text: string; model?: string; route?: string }
  | { kind: "thinking"; text: string; seconds?: number }
  | { kind: "error"; text: string; resumable?: boolean; stopped?: boolean }
  | { kind: "note"; text: string }
  /** note: Kairo's working notes written just before this step (the small notes button). */
  | { kind: "tool"; name: string; ok: boolean; summary: string; args: string; note?: string }
  /** Page screenshots from fetch_url; only the image IDs are saved (the gateway keeps the files). */
  | { kind: "images"; title: string; ids: string[]; captions: string[] }
  | { kind: "question"; question: string; options?: string[]; answer?: string; note?: string }
  | { kind: "terminal"; command: string; output: string; exitCode?: number | null; status: TerminalStatus; reason?: string; feedback?: string; note?: string }
  | { kind: "plan"; summary: string; steps: string[]; files: string[]; verification?: string; status: PlanCardStatus; feedback?: string }
  | { kind: "draft"; draft: PlanDraft; finalized?: boolean };

export type TerminalStatus = "pending" | "running" | "done" | "failed" | "rejected" | "auto";

/** Task state shown in Task history. pending = waiting for you (plan decision, stopped, interrupted). */
export type TaskStatus = "running" | "pending" | "failed" | "completed" | "open";
export interface ChatSummary {
  id: string; title: string; updatedAt: number; count: number;
  status?: TaskStatus; requests?: number; files?: number; tokens?: number; cost?: number; lastRequest?: string;
  /** Right now: working, waiting for the user (an approval, a question, a plan choice), or only queued messages. */
  live?: "running" | "needs" | "queued";
  /** Messages waiting in the queue for this chat. */
  queued?: number;
}

/** A message waiting to start (the Build chat was busy when it was sent). */
export interface QueueItemView {
  id: string; chatId: string; chatTitle: string; text: string; mode: GatewayMode;
  kind: "send" | "executePlan" | "resume";
  /** Why it waits, in plain words ("waits for “Fix login” to finish"). */
  waitingFor: string;
}

/** A choice the user made on a card, kept so a chat played back later shows it (see host/chatRuns.ts). */
export type UserActionView =
  | { kind: "answer"; callId: string; answer: string }
  | { kind: "approve"; callId: string; approved: boolean; scope?: "once" | "session" | "project"; feedback?: string }
  | { kind: "planDecision"; callId: string; approved: boolean; feedback?: string };

/** Tokens of one request (all model calls it made). */
export interface TurnUsage { prompt: number; completion: number; cacheRead: number; cacheWrite: number; requests: number; cost?: number; estimated?: boolean }

/** Result of comparing what a request changed with the plan it followed. */
export interface SelfCheckView {
  planned: string[];
  /** Planned files that were changed. */
  changed: string[];
  /** Planned files that were not changed. */
  missing: string[];
  /** Files changed during the request that were not in the plan (by commands or outside tools). */
  unexpected: string[];
  /** Files you edited while the request ran (never flagged for undo). */
  yours: string[];
  ok: boolean;
}

/** Rewind availability of one request (files can only be restored while history is not sealed). */
export interface TurnView { id: string; n: number; files: number; canBefore: boolean; canAfter: boolean; finished: boolean; text?: string; usage?: TurnUsage }

export type RewindMode = "both" | "chat" | "files";

/** Change history grouped by request (Kairo) or editing session (you). */
export interface ChangeGroupView {
  key: string;
  kind: "ai" | "human" | "external" | "restore";
  title: string;
  turnId?: string;
  start: number;
  end: number;
  files: { path: string; added: number; removed: number; ids: string[]; created: boolean; deleted: boolean; reviewed: boolean }[];
  /** Every change in the group was looked at (your own edits count as reviewed). */
  reviewed: boolean;
}

export interface DiffRowView { left?: { n: number; text: string; removed?: boolean }; right?: { n: number; text: string; added?: boolean }; gap?: boolean }

export interface ModelUsage { prompt: number; completion: number; requests: number; cost?: number }
/** Token usage of a chat (saved with it). Cost is only set when the provider reported it or a price is configured. */
export interface UsageTotals {
  prompt: number; completion: number; total: number; requests: number; estimated: number;
  cacheRead?: number; cacheWrite?: number; cost?: number; costCalls?: number;
  /** Prompt size of the latest model call (= how full the context is) and that model's window. */
  lastPrompt?: number; contextWindow?: number; lastModel?: string;
  byModel?: Record<string, ModelUsage>;
}

/** Workspace map state for the welcome card (counts come from the saved map). */
export interface MapSummaryView {
  createdAt: number; updatedAt: number; files: number; folders: number; areas: number; entryPoints: number; firstEntry?: string;
  routes: number; services: number; scripts: number; testCommand?: string; stack: string[]; aiWritten: boolean;
}
export interface MapStateView { status: "none" | "mapping" | "ready"; summary?: MapSummaryView }
export interface LastUsage { prompt: number; completion: number; total: number; estimated?: boolean; contextWindow?: number; model?: string; group?: string; cacheRead?: number; cacheWrite?: number; cost?: number }

/* ------------------------------------------------------------------ */
/* Host → webview                                                      */
/* ------------------------------------------------------------------ */

export type ApprovalKind = "read" | "edit" | "fetch" | "file" | "planFile" | "supabase";

/** What a Supabase change will do, shown on its approval card. */
export interface SupabaseApproval {
  title: string; detail: string; risks: string[]; project: string;
  /** Kairo backs it up first, so it can be undone. */
  undoable?: boolean;
  /** Set when an earlier try of a change failed in this request: which try this is, why the last one failed, what changed. */
  retry?: { attempt: number; error: string; changes: { op: "+" | "-"; text: string }[]; more?: number };
}

/** Second opinion from another model on a pending change. */
export type ReviewVerdict = "ok" | "issues" | "unclear";
export interface ReviewIssue { severity: "high" | "medium" | "low"; problem: string; fix: string; evidence?: string }
/** Advisory review of a completed Build turn, independent of approvals. */
export interface TurnReviewView { turnId: string; status: "running" | "done" | "error"; model?: string; verdict?: ReviewVerdict; summary?: string; issues?: ReviewIssue[]; error?: string }

/** A change's signed backup from the gateway, saved in the workspace (.kairo/db-backups). */
export interface SupabaseChange { record: any; sig: string; lines?: string[] }
/** One entry of Settings → Supabase → Changes. */
export interface SupabaseChangeView {
  id: string; at: string; title: string; tool: string;
  /** Plain summary: rows backed up, objects added/removed/changed, migration recorded. */
  lines: string[]; notes: string[]; undoable: boolean;
  /** Set when this change was undone (the id of the undo). */
  undoneBy?: string;
  /** Set when this entry is itself an undo. */
  undoOf?: string;
  migrationFile?: string;
}
/** The open "Undo this change?" box. */
export interface SupabaseUndoView { id: string; title: string; steps: string[]; conflicts: string[]; notes: string[]; busy?: "preview" | "undo"; error?: string; canForce?: boolean }

/** Supabase section of Settings: the sign-ins kept by the gateway and this workspace's choice. */
export interface SupabaseConnectionView { id: string; kind: "oauth" | "token"; label: string; needsSignIn?: boolean }
export interface SupabaseProjectView { ref: string; name: string; region?: string; status?: string }
export interface SupabaseStateView {
  /** False when the gateway could not be reached (or is too old to have Supabase). */
  available: boolean;
  connections: SupabaseConnectionView[];
  connectionId?: string;
  project?: { ref: string; name: string };
  projects?: SupabaseProjectView[];
  autoAllow: boolean;
  /** "login" while a browser sign-in is open, "test"/"projects"/"token" while working. */
  busy?: "login" | "test" | "projects" | "token";
  message?: { ok: boolean; text: string };
  /** This project's changes made through Kairo, newest first. */
  changes?: SupabaseChangeView[];
  undo?: SupabaseUndoView;
}

/**
 * One linked DeepSeek profile, as shown in the profile panel.
 * `status` drives what the panel offers: a "Solved" button for a captcha, a token box for
 * an invalidated login, a countdown while it rests.
 */
export interface DeepSeekAccountView {
  id: string;
  label: string;
  status: "ready" | "resting" | "captcha" | "token" | "paused";
  /** Human sentence shown under the profile name. */
  detail: string;
  /** For status "resting": when it frees up, so the panel can tick down locally. */
  until?: number;
}

/** A turn waiting for a profile's cool-down to finish. */
export interface DeepSeekQueueView { waiting: number; until: number }
export interface DeepSeekProfileView { dir: string; name: string }

export type ToWebview =
  | { type: "init"; mode: GatewayMode; model: GatewayModel; gatewayUrl: string; hasWorkspace: boolean; rootName: string; branch?: string; permissions: Permissions; textSizes: TextSizes; deepthink?: boolean;
  /** Meta AI Thinking toggle state for the open chat. */
  metaThink?: boolean; deepseekAccounts?: DeepSeekAccountView[]; deepseekQueue?: DeepSeekQueueView | null }
  | { type: "health"; ok: boolean }
  | { type: "state"; mode: GatewayMode }
  | { type: "chatgptState"; profileConfigured: boolean; connected: boolean; connecting: boolean }
  | { type: "deepseekAccounts"; accounts: DeepSeekAccountView[]; queue?: DeepSeekQueueView | null }
  | { type: "dsLinkState"; profiles: DeepSeekProfileView[]; linking: boolean; busy: boolean; progress: string[]; current: string | null }
  | { type: "model"; model: GatewayModel }
  | { type: "permissions"; permissions: Permissions }
  | { type: "textSizes"; textSizes: TextSizes }
  | { type: "branch"; branch?: string }
  | { type: "toast"; text: string }
  /** Finalizing the draft failed; the draft is back and can be finalized again. */
  | { type: "finalizeFailed"; error: string }
  /** The user typed "finalize": the draft card switches to "Finalizing" like a button click. */
  | { type: "finalizeFromChat" }
  /** Replace the text of the answer that is streaming (e.g. a raw plan JSON shown as a stage plan instead). */
  | { type: "replaceAnswer"; text: string }
  /** A lasting note in the chat (e.g. "retrying with the backup model"), recorded with the chat. */
  | { type: "notice"; text: string; caption?: string }
  | { type: "busy"; busy: boolean }
  | { type: "chatStart" }
  | { type: "chatEnd"; error?: string; stopped?: boolean; resumable?: boolean }
  | { type: "clear" }
  | { type: "userMessage"; text: string; attachments: { name: string; selection?: boolean; kind?: "image" | "text" }[]; turnId?: string }
  /** Which gateway model is answering (from the gateway's routing label). */
  | { type: "modelInUse"; group?: string; label: string }
  /** Token usage of one model response, when the provider reports it. */
  | { type: "usage"; prompt: number; completion: number; total: number; estimated?: boolean; contextWindow?: number; model?: string; group?: string; cacheRead?: number; cacheWrite?: number; cost?: number; costSource?: "reported" | "price" }
  | { type: "chatUsage"; usage: UsageTotals }
  | { type: "selfCheck"; check: SelfCheckView }
  | { type: "assistantDelta"; text: string }
  | { type: "assistantDone" }
  | { type: "thinkingDelta"; text: string }
  | { type: "thinkingDone" }
  | { type: "toolStart"; callId: string; name: string; args: string }
  | { type: "toolEnd"; callId: string; name: string; ok: boolean; summary: string }
  /** review "auto": a second opinion was started for this card (sensitive change). */
  | { type: "approvalRequest"; callId: string; kind: ApprovalKind; name: string; args: string; diff?: string; path?: string; supabase?: SupabaseApproval; review?: "auto" }
  /** What happened after an approved card ran (e.g. the SQL failed, so nothing was saved). */
  | { type: "approvalResult"; callId: string; ok: boolean; text: string }
  /** Second opinion on a card: running, then the verdict (or an error). */
  | { type: "reviewResult"; callId: string; status: "running" | "done" | "error"; model?: string; verdict?: ReviewVerdict; summary?: string; issues?: ReviewIssue[]; error?: string; thinking?: string; asked?: string }
  | { type: "turnReview"; review: TurnReviewView }
  /**
   * Auto-approve waits a few seconds so you can stop it: `until` (epoch ms) starts the countdown on a
   * card; `held` stops it and says why (you stopped it, the second opinion is checking or found problems).
   */
  | { type: "approvalCountdown"; callId: string; until?: number; held?: string }
  /** The countdown ran out: the card was approved automatically. */
  | { type: "autoApproved"; callId: string }
  | { type: "imageApprovalRequest"; callId: string; filename: string; provider: string; reason: string; question: string }
  | { type: "questionRequest"; callId: string; question: string; options?: string[] }
  /**
   * Terminal card: status "pending" waits for Run once / Reject; "auto" runs straight away; "countdown"
   * runs by itself after the auto-approve countdown (or after the second opinion says it looks right).
   */
  | { type: "terminalRequest"; callId: string; command: string; cwd: string; status: "pending" | "auto" | "countdown"; reason?: string; review?: "auto" }
  | { type: "terminalOutput"; callId: string; chunk: string }
  | { type: "terminalEnd"; callId: string; exitCode: number | null; ok: boolean }
  | { type: "planProposal"; callId: string; summary: string; steps: string[]; files: string[]; verification?: string; kind: "read" | "edit"; status: "read" | "auto" | "pending" }
  | { type: "draftPlan"; draft: PlanDraft; reviewId?: string }
  | { type: "planFinalizing" }
  | { type: "planReady"; plan: StagePlan; paused?: boolean; resumeNotBefore?: number; restore?: boolean; reviewId?: string; review?: "auto" }
  /** A request started in this chat (the transcript from here on can be played back). */
  | { type: "runStart"; runId: string }
  /** Plan execution really started (Approve Plan may have waited in the queue first). */
  | { type: "planStarted"; plan: StagePlan }
  /** Approve Plan did not start the plan (queued, rethinking, or cancelled). */
  | { type: "planNotStarted"; text?: string }
  /** Played back only: a choice the user made on a card. */
  | { type: "userAction"; action: UserActionView }
  | { type: "queue"; items: QueueItemView[] }
  | { type: "planCleared" }
  | { type: "stageProgress"; stage: number; total: number; phase: StagePhase; detail?: string; model?: string }
  | { type: "stageWorkers"; workers: StageWorkers }
  | { type: "discussPlanResult"; implicit?: boolean; ok: boolean; message: string }
  | { type: "planFinished" }
  | { type: "attachedFile"; name: string; path?: string; preview: string; selection: boolean; kind?: "text" | "image" }
  | { type: "chatLoaded"; id: string; entries: UiHistEntry[]; turns?: TurnView[]; turnReviews?: TurnReviewView[]; usage?: UsageTotals; askTaskComplete?: boolean; replay?: { id: string; events: ToWebview[] }; busy?: boolean }
  | { type: "turns"; turns: TurnView[] }
  | { type: "turnEnd"; turnId: string; files: number; failed: boolean; askComplete: boolean; usage?: TurnUsage }
  | { type: "resumeStart"; turnId: string; text: string }
  | { type: "restored"; text: string; undoCp?: string }
  | { type: "composerFill"; text: string }
  /** Offline speech to text (gateway): recording state and, when finished, the recognised text. */
  | { type: "voiceState"; state: "idle" | "starting" | "recording" | "transcribing"; text?: string; note?: string; error?: string; maxSeconds?: number; engine?: "parakeet" | "windows" }
  /** Screenshots fetch_url took of a web page (images stored in the gateway). */
  | { type: "toolImages"; callId: string; title: string; images: PageImage[] }
  /** Images for a saved chat, loaded on demand (missing = no longer stored). */
  | { type: "imagesLoaded"; key: string; images: { id: string; dataUrl: string }[] }
  | { type: "changes"; scope: "chat" | "workspace"; groups: ChangeGroupView[]; stats: { records: number; checkpoints: number; oldestRestorable: number | null } }
  | { type: "diff"; path: string; title: string; ids: string[]; rows: DiffRowView[]; binary?: boolean; tooLarge?: boolean; missing?: boolean; added: number; removed: number }
  | ({ type: "mapState"; background?: boolean; error?: string } & MapStateView)
  | { type: "mapProgress"; phase: number; total: number; label: string }
  | { type: "chatList"; chats: ChatSummary[]; activeId: string }
  | { type: "supabaseState"; state: SupabaseStateView };

/* ------------------------------------------------------------------ */
/* Webview → host                                                      */
/* ------------------------------------------------------------------ */

export type FromWebview =
  | { type: "ready" }
  | { type: "send"; text: string; attachments: Attachment[]; model: GatewayModel }
  | { type: "stop" }
  | { type: "newChat" }
  /** Close this chat cleanly and start a new one seeded with a summary of what was done. */
  | { type: "wrapUpChat" }
  | { type: "chatgptProfile" }
  | { type: "chatgptConnect" }
  | { type: "chatgptFresh" }
  | { type: "chatgptStop" }
  | { type: "setModel"; model: GatewayModel }
  | { type: "deepseekThink"; enabled: boolean }
  | { type: "metaThink"; enabled: boolean }
  | { type: "deepseekConnect" }
  /** A DeepSeek login pasted into the model menu (the bridge popup's Copy token JSON). */
  | { type: "deepseekPasteLogin"; text: string }
  /** Open the chosen Chrome profile and wait for the Meta AI bridge to hand its login over. */
  | { type: "metaConnect" }
  /** The user solved the captcha in that Chrome profile. */
  | { type: "dsAccountSolved"; accountId: string }
  /** A fresh token pasted for a profile whose login was invalidated. */
  | { type: "dsAccountToken"; accountId: string; token: string }
  | { type: "dsLinkGet" }
  | { type: "dsLinkStart"; selections: { dir: string; name: string }[] }
  | { type: "dsLinkNext" }
  | { type: "dsLinkToken"; token: string }
  | { type: "dsLinkStop" }
  | { type: "setMode"; mode: GatewayMode }
  | { type: "setPermission"; key: PermissionKey; value: boolean }
  | { type: "setTextSize"; key: keyof TextSizes; value: number }
  | { type: "approve"; callId: string; approved: boolean; scope?: "once" | "session" | "project"; feedback?: string }
  | { type: "stopCommand"; callId: string }
  | { type: "answer"; callId: string; answer: string }
  /** "Second opinion" on an approval or terminal card. */
  | { type: "review"; callId: string }
  /** "Wait, I'll decide" on a card that was counting down to auto-approve. */
  | { type: "holdApproval"; callId: string }
  | { type: "planDecision"; callId: string; approved: boolean; feedback?: string }
  | { type: "attachActiveFile" }
  | { type: "attachDropped"; path: string }
  | { type: "attachImage" }
  | { type: "voice"; action: "start" | "stop" | "cancel" }
  | { type: "loadImages"; key: string; ids: string[] }
  | { type: "persistHistory"; id: string; entries: UiHistEntry[]; runFrom?: { runId: string; index: number }; replayed?: string }
  | { type: "queueEdit"; id: string }
  | { type: "queueRemove"; id: string }
  | { type: "listChats" }
  | { type: "openChat"; id: string }
  | { type: "deleteChat"; id: string }
  | { type: "discussPlan"; keepChanges?: boolean }
  /** "Tell Kairo…" on a plan: revise the plan with this instruction, in one go (it stays a plan). */
  | { type: "revisePlan"; text: string }
  | { type: "finalizePlan"; model: GatewayModel }
  | { type: "executePlan"; model: GatewayModel; stageModels?: GatewayModel[] }
  | { type: "openFile"; path: string; line?: number; endLine?: number }
  /** A link in the chat: open it in the real browser (never inside the webview). */
  | { type: "openLink"; url: string }
  | { type: "openSettingsJson" }
  | { type: "rewind"; turnId: string; point: "before" | "after"; mode: RewindMode }
  | { type: "restoreCheckpoint"; cpId: string }
  | { type: "listChanges"; scope: "chat" | "workspace" }
  | { type: "getDiff"; ids: string[]; path: string; title: string }
  | { type: "openNativeDiff"; ids: string[]; path: string }
  | { type: "revertChanges"; ids: string[]; label: string }
  | { type: "clearUndoHistory" }
  | { type: "taskComplete"; turnId?: string }
  | { type: "resumeTurn" }
  | { type: "markReviewed"; ids: string[]; scope?: "chat" | "workspace" }
  | { type: "mapAnalyze" }
  | { type: "mapExport" }
  | { type: "mapOpen" }
  | { type: "supabase"; action: "refresh" | "login" | "cancelLogin" | "addToken" | "removeConnection" | "selectConnection" | "selectProject" | "loadProjects" | "test" | "setAutoAllow" | "undoPreview" | "undoConfirm" | "undoCancel" | "openBackups"; value?: string; label?: string; on?: boolean };
