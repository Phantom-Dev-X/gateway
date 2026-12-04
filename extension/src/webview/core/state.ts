import type { Attachment, ChatSummary, GatewayMode, LastUsage, MapStateView, Permissions, StagePlan, TurnView, UiHistEntry, UsageTotals } from "../../shared/protocol";
import { DEFAULT_PERMISSIONS } from "../../shared/protocol";
import { DEFAULT_MODEL, GatewayModel } from "../../shared/models";
import { send, webviewState } from "./vscode";

let awaitingPlanValue = false;
const planLockListeners: ((locked: boolean) => void)[] = [];
/** Called whenever a plan starts or stops waiting for the user's choice (the composer locks meanwhile). */
export function onPlanLock(fn: (locked: boolean) => void): void { planLockListeners.push(fn); }

/** Everything the webview remembers. Modules read and write it directly; it is deliberately plain. */
export const state = {
  mode: "plan" as GatewayMode,
  model: DEFAULT_MODEL as GatewayModel,
  busy: false,
  healthy: false,
  rootName: "",
  hasWorkspace: true,
  permissions: { ...DEFAULT_PERMISSIONS } as Permissions,
  chatId: "",
  chats: [] as ChatSummary[],
  /** Transcript entries of the open chat (saved by the host per chat). */
  entries: [] as UiHistEntry[],
  attachments: [] as Attachment[],
  /** Finalized staged plan waiting for Approve / running. */
  plan: null as StagePlan | null,
  planRunning: false,
  /** A plan card / draft / finalized plan needs the user's decision before new messages. */
  get awaitingPlan(): boolean { return awaitingPlanValue; },
  set awaitingPlan(v: boolean) {
    if (v === awaitingPlanValue) return;
    awaitingPlanValue = v;
    for (const fn of planLockListeners) fn(v);
  },
  /** Token totals of the open chat (saved per chat by the host). */
  tokens: { prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 } as UsageTotals,
  lastUsage: null as LastUsage | null,
  /** Rewind availability per request of the open chat. */
  turns: new Map<string, TurnView>(),
  askTaskComplete: true,
  /** Saved workspace map (from the host) and mapping progress. */
  map: { status: "none" } as MapStateView,
  mapProgress: null as { phase: number; total: number; label: string } | null,
};

let persistTimer: ReturnType<typeof setTimeout> | undefined;

function flush() {
  persistTimer = undefined;
  if (!state.chatId) return;
  webviewState.set({ chatId: state.chatId, mode: state.mode, model: state.model });
  send({ type: "persistHistory", id: state.chatId, entries: [...state.entries] });
}

/** Record a transcript entry; saving is debounced. */
export function record(entry: UiHistEntry): void {
  state.entries.push(entry);
  if (state.entries.length > 600) state.entries = state.entries.slice(-600);
  schedulePersist();
}

export function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(flush, 300);
}

export function flushPersist(): void {
  if (persistTimer) { clearTimeout(persistTimer); flush(); }
}
