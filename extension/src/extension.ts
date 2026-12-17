import * as vscode from "vscode";
import { KairoViewProvider } from "./host/KairoViewProvider";
import { watchEditorBuffers } from "./tools/editorBuffers";
import { MetaDiagnosticLog } from "./host/metaDiagnostics";

let provider: KairoViewProvider | undefined;

export function activate(context: vscode.ExtensionContext) {
  const metaDiagnostics = new MetaDiagnosticLog(context.globalStorageUri.fsPath);
  provider = new KairoViewProvider(context.extensionUri, context.globalState, context.workspaceState, context.storageUri, context.secrets, metaDiagnostics);
  context.subscriptions.push(
    watchEditorBuffers(),
    vscode.window.registerWebviewViewProvider(KairoViewProvider.viewType, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("kairo.refreshMetaInstructions", () => {
      provider?.refreshMetaInstructions();
      void vscode.window.showInformationMessage("Kairo will resend the Meta AI instructions on the next request. No chat was cleared.");
    }),
    vscode.commands.registerCommand("kairo.startMetaDetailedDiagnostics", async () => {
      const choice = await vscode.window.showWarningMessage(
        "Detailed Meta diagnostics will save full prompts and replies locally for 10 minutes. They may contain private files, paths, conversations or secrets. Review and remove anything sensitive before sharing. Continue?",
        { modal: true }, "Start capture"
      );
      if (choice !== "Start capture") return;
      try { await metaDiagnostics.ensure(); metaDiagnostics.startDetailed(); void vscode.window.showInformationMessage("Meta detailed capture is on for 10 minutes. Reproduce once, then open the Meta AI diagnostic log and review it before sharing."); }
      catch { void vscode.window.showErrorMessage("Could not create the Meta AI diagnostic log; capture was not started."); }
    }),
    vscode.commands.registerCommand("kairo.stopMetaDetailedDiagnostics", () => {
      metaDiagnostics.stopDetailed();
      void vscode.window.showInformationMessage("Meta detailed capture stopped. The log remains on your computer until you remove it.");
    }),
    vscode.commands.registerCommand("kairo.openMetaDiagnostics", async () => {
      try { const file = await metaDiagnostics.ensure(); await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file))); }
      catch { void vscode.window.showErrorMessage("Could not open the Meta AI diagnostic log."); }
    }),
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
