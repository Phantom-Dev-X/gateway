export type GatewayMode = "plan" | "build";
export type GatewayModel = "SONNET" | "OPUS" | "HAIKU";

export interface GatewayState {
  mode: GatewayMode;
  tokenStats?: unknown;
  groups?: unknown;
  [k: string]: unknown;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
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
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

export interface Attachment {
  name: string;
  path?: string;
  content: string;
  selection?: boolean;
  kind?: "text" | "image";
}

/** One restored chat transcript entry (UI history). */
export type UiHistEntry =
  | { kind: "user"; text: string; attachments: { name: string; selection?: boolean }[] }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string; seconds?: number }
  | { kind: "error"; text: string }
  | { kind: "note"; text: string }
  | { kind: "tool"; name: string; ok: boolean; summary: string; args: string }
  | { kind: "question"; question: string; options?: string[]; answer?: string }
  | { kind: "plan"; summary: string; steps: string[]; files: string[]; verification?: string; status: PlanCardStatus; feedback?: string };

/** read = read-only plan (auto), auto = auto-approved by setting, pending = waiting for the user. */
export type PlanCardStatus = "read" | "auto" | "pending" | "approved" | "changes" | "rejected" | "cancelled";

export type ToWebview =
  | { type: "init"; mode: GatewayMode; model: GatewayModel; gatewayUrl: string; hasWorkspace: boolean; rootName: string }
  | { type: "health"; ok: boolean; error?: string }
  | { type: "state"; mode: GatewayMode }
  | { type: "model"; model: GatewayModel }
  | { type: "chatStart" }
  | { type: "userMessage"; text: string; attachments: { name: string; selection?: boolean }[] }
  | { type: "assistantDelta"; text: string }
  | { type: "thinkingDelta"; text: string }
  | { type: "thinkingDone" }
  | { type: "assistantDone" }
  | { type: "toolStart"; callId: string; name: string; args: string }
  | { type: "toolEnd"; callId: string; name: string; ok: boolean; summary: string }
  | {
      type: "approvalRequest";
      callId: string;
      name: string;
      args: string;
      diff?: string;
    }
  | { type: "imageApprovalRequest"; callId: string; filename: string; provider: string; reason: string; question: string }
  | { type: "questionRequest"; callId: string; question: string; options?: string[] }
  | { type: "planProposal"; callId: string; summary: string; steps: string[]; files: string[]; verification?: string; kind: "read" | "edit"; status: "read" | "auto" | "pending" }
  | { type: "chatEnd"; error?: string }
  | { type: "clear" }
  | { type: "attachedFile"; name: string; path?: string; preview: string; selection: boolean; kind?: "text" | "image" }
  | { type: "busy"; busy: boolean }
  | { type: "restoreHistory"; entries: UiHistEntry[] }
  | { type: "chatLoaded"; id: string; entries: UiHistEntry[] }
  | { type: "chatList"; chats: { id: string; title: string; updatedAt: number; count: number }[]; activeId: string; legacyAvailable: boolean }
  | { type: "draftPlan"; draft: string }
  | { type: "planFinalizing" }
  | { type: "planReady"; plan: string; paused?: boolean; resumeNotBefore?: number }
  | { type: "planCleared" }
  | { type: "stageProgress"; stage: number; total: number; phase: "working" | "editing" | "checking" | "completed" | "waiting" | "review" | "paused" | "finished"; detail?: string }
  | { type: "discussPlanResult"; ok: boolean; message: string }
  | { type: "planFinished" }
  | { type: "shellPolicy"; enabled: boolean }
  | { type: "planPolicy"; enabled: boolean };

export type FromWebview =
  | { type: "ready" }
  | { type: "send"; text: string; attachments: Attachment[]; model: GatewayModel }
  | { type: "stop" }
  | { type: "clear" }
  | { type: "setModel"; model: GatewayModel }
  | { type: "setMode"; mode: GatewayMode }
  | { type: "approve"; callId: string; approved: boolean }
  | { type: "answer"; callId: string; answer: string }
  | { type: "attachActiveFile" }
  | { type: "attachDropped"; path: string }
  | { type: "attachImage" }
  | { type: "toggleAutoShell" }
  | { type: "toggleAutoPlans" }
  | { type: "planDecision"; callId: string; approved: boolean; feedback?: string }
  | { type: "persistHistory"; id: string; entries: UiHistEntry[] }
  | { type: "listChats" }
  | { type: "openChat"; id: string }
  | { type: "deleteChat"; id: string }
  | { type: "importLegacy" }
  | { type: "discussPlan"; keepChanges?: boolean }
  | { type: "finalizePlan"; model: GatewayModel }
  | { type: "executePlan"; model: GatewayModel };
