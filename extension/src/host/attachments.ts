import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import type { ToWebview } from "../shared/protocol";

type AttachedFile = Extract<ToWebview, { type: "attachedFile" }>;

const MAX_TEXT = 2 * 1024 * 1024;
const MAX_IMAGE = 5 * 1024 * 1024;
/** Picture formats that exist but cannot go to a model, so the refusal can say why. */
const IMAGE_OR_BINARY_IMAGE = /\.(?:avif|bmp|tiff?|heic|heif|jxl|psd|raw|cr2|nef|arw|dng|ico|svg)$/i;

/** The active editor's selection (or whole file) as an attachment. */
export function activeEditorAttachment(): AttachedFile | { error: string } {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return { error: "No active editor to attach." };
  const doc = editor.document;
  const sel = editor.selection;
  const hasSel = !sel.isEmpty;
  const base = doc.fileName.split(/[\\/]/).pop() || doc.fileName;
  const content = hasSel ? doc.getText(sel) : doc.getText();
  const name = hasSel ? `${base}:${sel.start.line + 1}` : base;
  if (Buffer.byteLength(content, "utf8") > MAX_TEXT) return { error: "Attachment is too large (max 2MB). No partial file was attached." };
  return { type: "attachedFile", name, path: vscode.workspace.asRelativePath(doc.uri, false), preview: content, selection: hasSel };
}

/** Image MIME type from magic bytes (never trust the extension). */
export function sniffImage(buf: Buffer): string | null {
  if (buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (/^GIF8[79]a$/.test(buf.subarray(0, 6).toString())) return "image/gif";
  return null;
}

/** A dropped or picked file: images become data URIs, text files must be UTF-8 and under 2MB. */
export async function fileAttachment(filePath: string): Promise<AttachedFile | { error: string } | null> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_IMAGE) return { error: "File is too large (max 5MB for images, 2MB for text)." };
    const buf = await fs.readFile(filePath);
    const name = path.basename(filePath);
    const mime = sniffImage(buf);
    if (mime) return { type: "attachedFile", name, preview: `data:${mime};base64,${buf.toString("base64")}`, selection: false, kind: "image" };
    if (stat.size > MAX_TEXT) return { error: "Text file is too large (max 2MB)." };
    if (buf.subarray(0, 1024).includes(0)) {
      // It is an image in a format the models cannot take (AVIF, BMP, TIFF, HEIC…), or a binary file.
      // "Only text files and images" reads as a mistake when the file IS a picture.
      if (IMAGE_OR_BINARY_IMAGE.test(name)) {
        return { error: `${name} is an image Kairo cannot send. Models here take PNG, JPEG, WebP and GIF: convert it (or take a screenshot as PNG) and attach that.` };
      }
      return { error: "Only text files and images can be attached." };
    }
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
    catch { return { error: "Only valid UTF-8 text files can be attached." }; }
    let rel = name;
    try { rel = vscode.workspace.asRelativePath(vscode.Uri.file(filePath), false); } catch { /* outside the workspace */ }
    return { type: "attachedFile", name, path: rel, preview: content, selection: false };
  } catch (e: any) {
    return { error: `Could not attach file: ${e?.message ?? e}` };
  }
}
