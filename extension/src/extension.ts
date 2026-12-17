import * as vscode from "vscode";
import { KairoViewProvider } from "./host/KairoViewProvider";
import { watchEditorBuffers } from "./tools/editorBuffers";

let provider: KairoViewProvider | undefined;

export function activate(context: vscode.ExtensionContext) {
  provider = new KairoViewProvider(context.extensionUri, context.globalState, context.workspaceState, context.storageUri, context.secrets);
  context.subscriptions.push(
    watchEditorBuffers(),
    vscode.window.registerWebviewViewProvider(KairoViewProvider.viewType, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("kairo.setMetaBridgeToken", async () => {
      const value = await vscode.window.showInputBox({ title: "Kairo: Meta AI bridge token", prompt: "Enter the same token used in KAIRO_BRIDGE_TOKEN. It is stored in VS Code Secret Storage.", password: true, ignoreFocusOut: true, validateInput: (v) => /^[A-Za-z0-9_-]{43,128}$/.test(v) ? undefined : "Use 43–128 base64url characters (A–Z, a–z, 0–9, _ or -)." });
      if (value !== undefined) { await context.secrets.store("kairo.metaBridgeToken", value); void vscode.window.showInformationMessage("Kairo Meta AI bridge token saved."); }
    }),
    vscode.commands.registerCommand("kairo.open", () => vscode.commands.executeCommand(`${KairoViewProvider.viewType}.focus`)),
    vscode.commands.registerCommand("kairo.newChat", () => provider?.newChat()),
    vscode.commands.registerCommand("kairo.attachActiveFile", () => provider?.attachActiveFile()),
    vscode.commands.registerCommand("kairo.stop", () => provider?.stopGeneration()),
    vscode.commands.registerCommand("kairo.analyzeWorkspace", () => provider?.analyzeWorkspace()),
    vscode.commands.registerCommand("kairo.exportWorkspaceMap", () => provider?.exportWorkspaceMap()),
    vscode.commands.registerCommand("kairo.forgetWorkspaceMap", () => provider?.forgetWorkspaceMap()),
    vscode.commands.registerCommand("kairo.rebuildCodeIndex", () => provider?.rebuildCodeIndex()),
    vscode.commands.registerCommand("kairo.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", "kairo")),
    { dispose: () => provider?.dispose() }
  );
}

export function deactivate() {
  provider?.dispose();
  provider = undefined;
}
