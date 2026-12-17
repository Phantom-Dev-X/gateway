import * as vscode from "vscode";
import { DEFAULT_PERMISSIONS, PermissionKey, Permissions, TextSizes, clampTextSize } from "../shared/protocol";
import { DEFAULT_MODEL, GatewayModel, isGatewayModel } from "../shared/models";

/** All Kairo settings live under this section (`kairo.*` in settings.json). */
export const SECTION = "kairo";

/** Setting key for each permission switch. */
export const PERMISSION_SETTINGS: Record<PermissionKey, string> = {
  autoReads: "autoApprove.reads",
  autoEdits: "autoApprove.edits",
  autoTerminal: "autoApprove.terminal",
  autoChecks: "autoApprove.checks",
  autoReview: "review.auto",
  confirmDestructive: "confirmDestructive",
  planFirst: "build.planFirst",
};

function cfg() {
  return vscode.workspace.getConfiguration(SECTION);
}

export function gatewayUrl(): string {
  return cfg().get<string>("gatewayUrl", "http://localhost:4000");
}

export function defaultModel(): GatewayModel {
  const m = cfg().get<string>("model", DEFAULT_MODEL);
  return isGatewayModel(m) ? m : DEFAULT_MODEL;
}

export async function saveDefaultModel(model: GatewayModel): Promise<void> {
  await cfg().update("model", model, vscode.ConfigurationTarget.Global);
}

export function customInstructions(): string {
  return cfg().get<string>("customInstructions", "");
}

/**
 * Permissions are read from USER settings only: a cloned repository's .vscode/settings.json
 * must never be able to switch approvals off.
 */
export function permissions(): Permissions {
  const out = { ...DEFAULT_PERMISSIONS };
  for (const key of Object.keys(PERMISSION_SETTINGS) as PermissionKey[]) {
    const v = cfg().inspect<boolean>(PERMISSION_SETTINGS[key])?.globalValue;
    if (typeof v === "boolean") out[key] = v;
  }
  return out;
}

export async function setPermission(key: PermissionKey, value: boolean): Promise<Permissions> {
  if (!(key in PERMISSION_SETTINGS)) throw new Error(`Unknown permission: ${key}`);
  await cfg().update(PERMISSION_SETTINGS[key], value, vscode.ConfigurationTarget.Global);
  return permissions();
}

/** Text sizes (percent) from the user's settings, clamped to the allowed range. */
export function textSizes(): TextSizes {
  const c = cfg();
  return { text: clampTextSize(c.get<number>("appearance.textSize", 100)), notes: clampTextSize(c.get<number>("appearance.notesTextSize", 100)) };
}

export async function setTextSize(key: keyof TextSizes, value: number): Promise<TextSizes> {
  const setting = key === "notes" ? "appearance.notesTextSize" : key === "text" ? "appearance.textSize" : "";
  if (!setting) throw new Error(`Unknown text size: ${key}`);
  const v = clampTextSize(value);
  await cfg().update(setting, v === 100 ? undefined : v, vscode.ConfigurationTarget.Global);
  return textSizes();
}

export interface HistorySettings { recordHumanEdits: boolean; maxCheckpoints: number; maxDays: number; maxBytes: number; archiveThreshold: number; keepRequests: number; askTaskComplete: boolean }
export function historySettings(): HistorySettings {
  const c = cfg();
  const num = (k: string, d: number, min: number) => { const v = Number(c.get<number>(k, d)); return Number.isFinite(v) ? Math.max(min, v) : d; };
  return {
    recordHumanEdits: c.get<boolean>("history.recordHumanEdits", true),
    maxCheckpoints: num("history.maxCheckpoints", 200, 10),
    maxDays: num("history.maxDays", 30, 1),
    maxBytes: num("history.maxStorageMB", 300, 20) * 1024 * 1024,
    archiveThreshold: num("archive.thresholdTokens", 0, 0),
    keepRequests: Math.round(num("archive.keepRequests", 3, 1)),
    askTaskComplete: c.get<boolean>("askTaskComplete", true),
  };
}

/** Refresh the saved workspace map quietly when the project structure changes. */
export const mapAutoRefresh = (): boolean => cfg().get<boolean>("workspaceMap.autoRefresh", true);

/** Optional prices (USD per million tokens) keyed by part of a model name, for the chat's cost line. */
export const usagePrices = (): Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }> => {
  const v = cfg().get<Record<string, any>>("usage.prices", {});
  return v && typeof v === "object" ? v : {};
};

/** Only an application-wide port can direct requests carrying the bridge token. */
export function metaBridgePort(): number {
  return cfg().inspect<number>("metaBridgePort")?.globalValue ?? 4318;
}
