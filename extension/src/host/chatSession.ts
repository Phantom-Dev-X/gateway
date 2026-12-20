import type { GatewayMode, PermissionKey, ToWebview } from "../shared/protocol";
import type { GatewayModel } from "../shared/models";
import type { AgentLoop } from "../agent/loop";
import type { TurnInfo } from "./turns";
import type { RunBuffer } from "./chatRuns";

/** One chat's agent and what it is doing. Every chat has its own; several can run at once. */
export interface ChatSession {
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
export const LIST_EVENTS = new Set<ToWebview["type"]>(["busy", "chatEnd", "approvalRequest", "imageApprovalRequest", "questionRequest", "terminalRequest", "planProposal", "draftPlan", "planReady", "approvalResult", "terminalEnd", "planCleared", "autoApproved"]);
export const QUEUE_KEY = "kairo.queue.v1";

/** Confirmation shown before a permission is switched to the less safe value. */
export const RISKY_SWITCH: Partial<Record<PermissionKey, { when: boolean; message: string; confirm: string }>> = {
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
