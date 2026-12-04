import * as vscode from "vscode";
import { DEFAULT_PERMISSIONS, PermissionKey, Permissions } from "../shared/protocol";
import { DEFAULT_MODEL, GatewayModel, isGatewayModel } from "../shared/models";

/** All Kairo settings live under this section (`kairo.*` in settings.json). */
export const SECTION = "kairo";

/** Setting key for each permission switch. */
export const PERMISSION_SETTINGS: Record<PermissionKey, string> = {
  autoReads: "autoApprove.reads",
  autoEdits: "autoApprove.edits",
  autoTerminal: "autoApprove.terminal",
  confirmDestructive: "confirmDestructive",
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

export type VisionProvider = "groq" | "openrouter" | "cloudflare";
export function visionProvider(): VisionProvider {
  return cfg().inspect<VisionProvider>("visionProvider")?.globalValue || "groq";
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
