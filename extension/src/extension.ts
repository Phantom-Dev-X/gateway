import * as vscode from "vscode";
import { KairoViewProvider } from "./host/KairoViewProvider";
import { watchEditorBuffers } from "./tools/editorBuffers";
import { chatGPTConnection } from "./gateway/chatgpt";
import { MetaDiagnosticLog } from "./host/metaDiagnostics";

let provider: KairoViewProvider | undefined;

export function activate(context: vscode.ExtensionContext) {
  const metaDiagnostics = new MetaDiagnosticLog(context.globalStorageUri.fsPath);
  provider = new KairoViewProvider(context.extensionUri, context.globalState, context.workspaceState, context.storageUri, context.secrets, metaDiagnostics);
  context.subscriptions.push(
    watchEditorBuffers(),
    vscode.window.registerWebviewViewProvider(KairoViewProvider.viewType, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("kairo.connectChatGPT", async () => {
      const choice = await vscode.window.showWarningMessage("ChatGPT will receive your Kairo requests, instructions, selected context and tool results. Use a new empty chat. Existing tool approvals still apply. Continue?", { modal: true }, "Continue");
      if (choice !== "Continue") return;
      const id = await vscode.window.showInputBox({ title: "Kairo: Connect ChatGPT", prompt: "Paste the Chrome bridge extension ID shown in its popup.", ignoreFocusOut: true, validateInput: v => /^[a-p]{32}$/.test(v.trim()) ? undefined : "Enter the 32-letter Chrome extension ID." });
      if (!id) return;
      try {
        const port = await chatGPTConnection.start(id.trim());
        const action = await vscode.window.showInformationMessage(`Kairo ChatGPT bridge is listening locally on port ${port}. Enter this port in the Chrome bridge popup, then paste its pairing token.`, "Copy pairing token");
        if (action) { const p=chatGPTConnection.pairing(); if (p) await vscode.env.clipboard.writeText(p.token); }
      } catch (e: any) { void vscode.window.showErrorMessage(`Could not start the ChatGPT bridge: ${String(e?.message || "unknown error")}`); }
    }),
    vscode.commands.registerCommand("kairo.copyChatGPTToken", async () => {
      const p=chatGPTConnection.pairing();
      if (!p) { void vscode.window.showWarningMessage("ChatGPT bridge is not running. Use Kairo: Connect ChatGPT Chrome tab first."); return; }
      await vscode.env.clipboard.writeText(p.token);
      void vscode.window.showInformationMessage(`Pairing token copied. The local bridge port is ${p.port}. Keep the token private.`);
    }),
    vscode.commands.registerCommand("kairo.disconnectChatGPT", async () => {
      await chatGPTConnection.stop();
      void vscode.window.showInformationMessage("Kairo ChatGPT bridge disconnected. If a message was in progress, check ChatGPT before retrying.");
    }),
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
  void chatGPTConnection.stop();
  provider?.dispose();
  provider = undefined;
}
