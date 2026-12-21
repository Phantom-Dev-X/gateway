import * as fs from "fs/promises";
import * as crypto from "crypto";
import * as vscode from "vscode";
import { resolveWorkspacePath } from "../host/paths";
import { adaptEditToFile, parseEditParts, ToolResult } from "../tools";

const MAX_BACKUP_BYTES = 2 * 1024 * 1024;
type Saved = { original: Buffer | null; expected: Buffer | null; name: string };
function equal(a: Buffer | null, b: Buffer | null) { return a === null ? b === null : b !== null && a.equals(b); }
async function read(path: string): Promise<Buffer | null> {
  try {
    const st = await fs.lstat(path);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("not a regular file");
    if (st.size > MAX_BACKUP_BYTES) throw new Error("file exceeds 2MB checkpoint limit");
    return await fs.readFile(path);
  } catch (e: any) { if (e?.code === "ENOENT") return null; throw e; }
}
function text(data: Buffer): string {
  const str = new TextDecoder("utf-8", { fatal: true }).decode(data);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(str)) throw new Error("unsupported binary file");
  return str;
}
function dirty(path: string): boolean {
  return vscode.workspace.textDocuments.some(d => d.uri.fsPath === path && d.isDirty);
}

/** Session-only snapshot of changes from ONE unfinished execution stage. */
export class StageCheckpoint {
  private files = new Map<string, Saved>();
  private unsafeReason = "";
  constructor(readonly stage: number) {}
  markUnsafe(reason: string) { if (!this.unsafeReason) this.unsafeReason = reason; }

  async run(name: string, raw: string, invoke: () => Promise<ToolResult>): Promise<ToolResult> {
    if (name === "undo_changes") {
      this.markUnsafe("Recorded changes were reverted during the stage; they are tracked in the change history instead.");
      return invoke();
    }
    if (name === "run_command" || name === "save_image" || name === "generate_image") {
      this.markUnsafe(name === "run_command" ? "A shell command ran and may have changed files outside the tracked edits." : "An image asset operation cannot be safely reversed automatically.");
      return invoke();
    }
    if (name !== "edit_file" && name !== "write_file") return invoke();
    let abs: string, data: Buffer | null, predicted: Buffer;
    try {
      const args = JSON.parse(raw || "{}"); abs = resolveWorkspacePath(args.path);
      if (dirty(abs)) throw new Error("file has unsaved editor changes");
      data = await read(abs);
      const record = this.files.get(abs);
      if (record && !equal(data, record.expected)) { this.markUnsafe(`File changed outside the stage: ${args.path}`); throw new Error("file changed outside the stage"); }
      if (name === "write_file") {
        if (typeof args.content !== "string") throw new Error("write_file requires text content");
        if (data) text(data);
        predicted = Buffer.from(args.content, "utf8");
      } else {
        if (!data) throw new Error("file not found");
        const source = text(data), parts = parseEditParts(args);
        if (!parts.target) throw new Error("empty edit target");
        let start = 0, end = source.length;
        if (args.start_line !== undefined || args.end_line !== undefined || args.expected_sha256 !== undefined) {
          const starts = [0]; for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
          if (!Number.isInteger(args.start_line) || !Number.isInteger(args.end_line) || args.start_line < 1 || args.end_line < args.start_line || args.end_line > starts.length || crypto.createHash("sha256").update(source).digest("hex") !== args.expected_sha256) throw new Error("stale or invalid edit range");
          start = starts[args.start_line - 1]; end = args.end_line < starts.length ? starts[args.end_line] : source.length;
        }
        // The same normalisation edit_file applies (CRLF files, pasted line-number prefixes): without
        // it every edit to a CRLF file was refused here even though the real edit would have worked.
        const aimed = adaptEditToFile(source, parts.target, parts.replacement, start);
        const first = source.indexOf(aimed.target, start), next = first < 0 ? -1 : source.indexOf(aimed.target, first + 1);
        if (first < 0 || first + aimed.target.length > end || (next !== -1 && next + aimed.target.length <= end)) {
          return { ok: false, output: "target is not unique or not found; use find_edit_match to inspect one candidate at a time." };
        }
        predicted = Buffer.from(source.slice(0, first) + aimed.replacement + source.slice(first + aimed.target.length), "utf8");
      }
      if (predicted.length > MAX_BACKUP_BYTES) throw new Error("result exceeds 2MB checkpoint limit");
      text(predicted);
      if (!record) this.files.set(abs, { original: data, expected: data, name: String(args.path) });
    } catch (e: any) { return { ok: false, output: `Stage edit blocked: cannot safely checkpoint (${e?.message || e}).` }; }
    let result: ToolResult;
    try { result = await invoke(); } catch (e) { this.markUnsafe("A stage edit failed unexpectedly; inspect files manually."); throw e; }
    try {
      const after = await read(abs!);
      const record = this.files.get(abs!)!;
      if (result.ok && equal(after, predicted!)) record.expected = predicted!;
      else if (!equal(after, data!)) this.markUnsafe(`File changed unexpectedly during the stage: ${record.name}`);
    } catch { this.markUnsafe("A changed file could not be verified after the edit."); }
    return result;
  }

  async rollback(): Promise<{ ok: boolean; message: string }> {
    if (this.unsafeReason) return { ok: false, message: `${this.unsafeReason} Automatic undo was not attempted. Review changes manually.` };
    const changed = [...this.files.entries()].filter(([, r]) => !equal(r.original, r.expected));
    if (!changed.length) return { ok: true, message: "No tracked partial edits to undo." };
    try {
      const edit = new vscode.WorkspaceEdit();
      const docs: vscode.TextDocument[] = [];
      for (const [abs, r] of changed) {
        if (resolveWorkspacePath(abs) !== abs || dirty(abs) || !equal(await read(abs), r.expected)) throw new Error(`${r.name} changed after the stage or has unsaved changes`);
        const uri = vscode.Uri.file(abs);
        if (r.original === null) {
          edit.deleteFile(uri, { ignoreIfNotExists: false });
        } else {
          const doc = await vscode.workspace.openTextDocument(uri);
          if (doc.isDirty || doc.getText() !== text(r.expected!)) throw new Error(`${r.name} has changed in the editor`);
          edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text(r.original));
          docs.push(doc);
        }
      }
      // Recheck immediately before applying a single workspace edit. VS Code and external
      // programs can still race these checks; failure is reported, never claimed successful.
      for (const [abs, r] of changed) if (dirty(abs) || !equal(await read(abs), r.expected)) throw new Error(`${r.name} changed during undo preparation`);
      if (!await vscode.workspace.applyEdit(edit)) throw new Error("VS Code could not apply the undo");
      for (const doc of docs) if (!await doc.save()) throw new Error(`Could not save ${doc.uri.fsPath}`);
      for (const [abs, r] of changed) if (!equal(await read(abs), r.original)) throw new Error(`Could not verify ${r.name} after undo`);
      return { ok: true, message: `Undid ${changed.length} paused-stage file ${changed.length === 1 ? "change" : "changes"}; completed stages were kept.` };
    } catch (e: any) {
      this.markUnsafe("Undo could not be safely completed; review the listed files before making further changes.");
      return { ok: false, message: `Automatic undo stopped: ${e?.message || e}. Check the files manually; an undo might be partial.` };
    }
  }
}
