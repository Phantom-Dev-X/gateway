/**
 * Everything the extension host and the Kairo webview say to each other, plus the chat/tool
 * types both sides use. This file is the single source of truth: the webview imports it too,
 * so a message type can never drift between the two sides.
 */
import type { GatewayModel } from "./models";
export type { GatewayModel } from "./models";

export type GatewayMode = "plan" | "build";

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
  /** Plans that change files start without waiting (edits are always behind an accepted plan). */
  autoEdits: boolean;
  /** Terminal commands run without a Run once / Reject card. */
  autoTerminal: boolean;
  /** Risky commands (rm -rf, force push, curl | sh …) always ask, even with auto-approve on. */
  confirmDestructive: boolean;
}

export type PermissionKey = keyof Permissions;

export const DEFAULT_PERMISSIONS: Permissions = { autoReads: true, autoEdits: false, autoTerminal: false, confirmDestructive: true };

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

export type StagePhase = "working" | "editing" | "checking" | "completed" | "waiting" | "review" | "paused" | "finished";

/* ------------------------------------------------------------------ */
/* Saved transcript (what the webview re-renders when a chat reopens)  */
/* ------------------------------------------------------------------ */

export type UiHistEntry =
  | { kind: "user"; text: string; attachments: { name: string; selection?: boolean }[] }
  | { kind: "assistant"; text: string; model?: string }
  | { kind: "thinking"; text: string; seconds?: number }
  | { kind: "error"; text: string }
  | { kind: "note"; text: string }
  | { kind: "tool"; name: string; ok: boolean; summary: string; args: string }
  | { kind: "question"; question: string; options?: string[]; answer?: string }
  | { kind: "terminal"; command: string; output: string; exitCode?: number | null; status: TerminalStatus; reason?: string }
  | { kind: "plan"; summary: string; steps: string[]; files: string[]; verification?: string; status: PlanCardStatus; feedback?: string }
  | { kind: "draft"; draft: PlanDraft; finalized?: boolean };

export type TerminalStatus = "pending" | "running" | "done" | "failed" | "rejected" | "auto";

export interface ChatSummary { id: string; title: string; updatedAt: number; count: number }

/* ------------------------------------------------------------------ */
/* Host → webview                                                      */
/* ------------------------------------------------------------------ */

export type ApprovalKind = "read" | "edit" | "fetch";

export type ToWebview =
  | { type: "init"; mode: GatewayMode; model: GatewayModel; gatewayUrl: string; hasWorkspace: boolean; rootName: string; branch?: string; permissions: Permissions }
  | { type: "health"; ok: boolean }
  | { type: "state"; mode: GatewayMode }
  | { type: "model"; model: GatewayModel }
  | { type: "permissions"; permissions: Permissions }
  | { type: "branch"; branch?: string }
  | { type: "toast"; text: string }
  | { type: "busy"; busy: boolean }
  | { type: "chatStart" }
  | { type: "chatEnd"; error?: string }
  | { type: "clear" }
  | { type: "userMessage"; text: string; attachments: { name: string; selection?: boolean }[] }
  /** Which gateway model is answering (from the gateway's routing label). */
  | { type: "modelInUse"; group?: string; label: string }
  /** Token usage of one model response, when the provider reports it. */
  | { type: "usage"; prompt: number; completion: number; total: number }
  | { type: "assistantDelta"; text: string }
  | { type: "assistantDone" }
  | { type: "thinkingDelta"; text: string }
  | { type: "thinkingDone" }
  | { type: "toolStart"; callId: string; name: string; args: string }
  | { type: "toolEnd"; callId: string; name: string; ok: boolean; summary: string }
  | { type: "approvalRequest"; callId: string; kind: ApprovalKind; name: string; args: string; diff?: string }
  | { type: "imageApprovalRequest"; callId: string; filename: string; provider: string; reason: string; question: string }
  | { type: "questionRequest"; callId: string; question: string; options?: string[] }
  /** Terminal card: status "pending" waits for Run once / Reject; "auto" runs straight away. */
  | { type: "terminalRequest"; callId: string; command: string; cwd: string; status: "pending" | "auto"; reason?: string }
  | { type: "terminalOutput"; callId: string; chunk: string }
  | { type: "terminalEnd"; callId: string; exitCode: number | null; ok: boolean }
  | { type: "planProposal"; callId: string; summary: string; steps: string[]; files: string[]; verification?: string; kind: "read" | "edit"; status: "read" | "auto" | "pending" }
  | { type: "draftPlan"; draft: PlanDraft }
  | { type: "planFinalizing" }
  | { type: "planReady"; plan: StagePlan; paused?: boolean; resumeNotBefore?: number }
  | { type: "planCleared" }
  | { type: "stageProgress"; stage: number; total: number; phase: StagePhase; detail?: string }
  | { type: "discussPlanResult"; ok: boolean; message: string }
  | { type: "planFinished" }
  | { type: "attachedFile"; name: string; path?: string; preview: string; selection: boolean; kind?: "text" | "image" }
  | { type: "chatLoaded"; id: string; entries: UiHistEntry[] }
  | { type: "chatList"; chats: ChatSummary[]; activeId: string };

/* ------------------------------------------------------------------ */
/* Webview → host                                                      */
/* ------------------------------------------------------------------ */

export type FromWebview =
  | { type: "ready" }
  | { type: "send"; text: string; attachments: Attachment[]; model: GatewayModel }
  | { type: "stop" }
  | { type: "newChat" }
  | { type: "setModel"; model: GatewayModel }
  | { type: "setMode"; mode: GatewayMode }
  | { type: "setPermission"; key: PermissionKey; value: boolean }
  | { type: "approve"; callId: string; approved: boolean; scope?: "once" | "session" }
  | { type: "answer"; callId: string; answer: string }
  | { type: "planDecision"; callId: string; approved: boolean; feedback?: string }
  | { type: "attachActiveFile" }
  | { type: "attachDropped"; path: string }
  | { type: "attachImage" }
  | { type: "persistHistory"; id: string; entries: UiHistEntry[] }
  | { type: "listChats" }
  | { type: "openChat"; id: string }
  | { type: "deleteChat"; id: string }
  | { type: "discussPlan"; keepChanges?: boolean }
  | { type: "finalizePlan"; model: GatewayModel }
  | { type: "executePlan"; model: GatewayModel; stageModels?: GatewayModel[] }
  | { type: "openFile"; path: string; line?: number }
  | { type: "openSettingsJson" };
