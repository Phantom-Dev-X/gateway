import * as fs from "fs/promises";
import * as vscode from "vscode";

// A baseline is remembered only while VS Code reports the document clean. When a document was
// already dirty at activation, the original disk bytes are unknown and automatic saving is refused.
const clean = new WeakMap<vscode.TextDocument, string>();

export function rememberClean(doc: vscode.TextDocument): void {
  if (!doc.isDirty && doc.uri.scheme === "file") clean.set(doc, doc.getText());
}

export function watchEditorBuffers(): vscode.Disposable {
  for (const doc of vscode.workspace.textDocuments) rememberClean(doc);
  const open = vscode.workspace.onDidOpenTextDocument(rememberClean);
  const saved = vscode.workspace.onDidSaveTextDocument(rememberClean);
  return { dispose() { open.dispose(); saved.dispose(); } };
}

/** Save a user buffer only when its clean baseline, disk and last AI read still agree. */
export async function saveDirtyEditor(abs: string, expectedRead: string | undefined, digest: (text: string) => string): Promise<{ ok: boolean; saved: boolean; output: string }> {
  const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (!doc?.isDirty) return { ok: true, saved: false, output: "No unsaved editor changes to save." };
  const baseline = clean.get(doc);
  if (baseline === undefined) return { ok: false, saved: false, output: "The file was already unsaved before Kairo could establish a safe saved baseline. Ask the user to compare the editor and disk versions and save manually; do not overwrite either." };
  const text = doc.getText();
  const version = doc.version;
  if (!expectedRead || expectedRead !== digest(text)) return { ok: false, saved: false, output: "The unsaved editor content has not been read in its current state. Read the editor version first, then retry; do not overwrite it." };
  let disk: string;
  try { disk = await fs.readFile(abs, "utf8"); }
  catch { return { ok: false, saved: false, output: "The saved file is missing or unreadable. Ask the user to compare and save manually; do not recreate or overwrite it." }; }
  if (disk !== baseline || !doc.isDirty || doc.version !== version || doc.getText() !== text) return { ok: false, saved: false, output: "The disk or editor changed since the safe baseline was recorded. Ask the user to compare both versions and resolve the conflict; do not overwrite either." };
  try {
    const saved = await doc.save();
    if (!saved || doc.isDirty) return { ok: false, saved: false, output: "VS Code could not safely save the editor changes, or more unsaved changes appeared. Ask the user to resolve the save conflict; do not overwrite either version." };
  } catch (e: any) {
    return { ok: false, saved: false, output: `VS Code could not save the editor changes (${String(e?.message || e)}). Ask the user to resolve the conflict; do not overwrite either version.` };
  }
  rememberClean(doc);
  return { ok: true, saved: true, output: "Saved your unsaved editor changes through VS Code before continuing." };
}
