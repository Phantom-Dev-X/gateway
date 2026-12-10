import * as vscode from "vscode";
import { KairoViewProvider } from "./host/KairoViewProvider";
import { watchEditorBuffers } from "./tools/editorBuffers";

let provider: KairoViewProvider | undefined;

export function activate(context: vscode.ExtensionContext) {
  provider = new KairoViewProvider(context.extensionUri, context.globalState, context.workspaceState, context.storageUri);
  context.subscriptions.push(
    watchEditorBuffers(),
    vscode.window.registerWebviewViewProvider(KairoViewProvider.viewType, provider, { webviewOptions: { retainContextWhenHidden: true } }),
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
