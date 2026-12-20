import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";
import { currentRunContext } from "../tools/runContext";

/** Resolve a tool-supplied path strictly inside the first workspace folder. */
export function resolveWorkspacePath(inputPath: string): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new Error("No workspace folder open.");
  }
  // Worker runs (Batch 5) resolve against their sandbox copy — real files stay untouched.
  const root = currentRunContext()?.sandboxRoot || folders[0].uri.fsPath;
  if (!inputPath || typeof inputPath !== "string") {
    throw new Error("path is required");
  }
  // Disallow null bytes and home expansion tricks
  if (inputPath.includes("\0")) {
    throw new Error("Invalid path");
  }
  const abs = path.resolve(root, inputPath);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace: ${inputPath}`);
  }
  // Lexical containment alone is insufficient: a symlink inside the workspace
  // could point to a location outside it. Resolve the nearest existing parent.
  const realRoot = fs.realpathSync(root);
  let existing = abs;
  while (true) {
    try { fs.lstatSync(existing); break; }
    catch (err: any) {
      if (err.code !== "ENOENT") throw err;
      const parent = path.dirname(existing);
      if (parent === existing) throw new Error("Cannot resolve path safely");
      existing = parent;
    }
  }
  // An unresolved (dangling) symlink throws rather than being followed on write.
  const realExisting = fs.realpathSync(existing);
  const realRel = path.relative(realRoot, realExisting);
  if (realRel === ".." || realRel.startsWith(".." + path.sep) || path.isAbsolute(realRel)) {
    throw new Error(`Path escapes workspace through a symlink: ${inputPath}`);
  }
  return abs;
}

export function getWorkspaceRoot(): string {
  const sandbox = currentRunContext()?.sandboxRoot;
  if (sandbox) return sandbox;
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new Error("No workspace folder open.");
  }
  return folders[0].uri.fsPath;
}

export function toWorkspaceRelative(abs: string): string {
  const root = getWorkspaceRoot();
  return path.relative(root, abs).split(path.sep).join("/");
}
