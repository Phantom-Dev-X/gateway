import * as vscode from "vscode";
import { StudioSidebarProvider } from "./sidebar";

let provider: StudioSidebarProvider | undefined;

export function activate(context: vscode.ExtensionContext) {
  provider = new StudioSidebarProvider(context.extensionUri, context.globalState, context.workspaceState);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(StudioSidebarProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("studioIndexCoder.open", async () => {
      await vscode.commands.executeCommand("studioIndexCoder.sidebar.focus");
    }),
    vscode.commands.registerCommand("studioIndexCoder.newChat", () => provider?.newChat()),
    vscode.commands.registerCommand("studioIndexCoder.attachActiveFile", () => void provider?.attachActiveFile()),
    vscode.commands.registerCommand("studioIndexCoder.stop", () => provider?.stopGeneration()),
    { dispose: () => provider?.dispose() }
  );
}

export function deactivate() {
  provider?.dispose();
  provider = undefined;
}
