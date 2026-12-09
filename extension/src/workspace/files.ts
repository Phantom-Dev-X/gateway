import * as fsp from "fs/promises";
import * as path from "path";

/** Folders never worth mapping or indexing: dependencies, build output, caches, VCS. */
export const SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "out", "build", ".next", ".nuxt", ".svelte-kit", ".output", ".cache",
  ".parcel-cache", ".turbo", ".vercel", "coverage", "__pycache__", ".mypy_cache", ".ruff_cache", ".pytest_cache", ".tox",
  "target", ".venv", "venv", "env", ".gradle", ".idea", ".vscode-test", "bower_components", "vendor", "Pods", ".dart_tool",
  ".terraform", "tmp", ".tmp", "logs",
]);

/** Folders skipped even when looking inside a skipped folder (a library's own node_modules, VCS data). */
export const ALWAYS_SKIP = new Set(["node_modules", ".git", ".hg", ".svn"]);

/**
 * Is this workspace-relative folder inside one that is skipped by default (node_modules, dist…)?
 * Then the AI asked for it explicitly (e.g. a library's type definitions), so its contents
 * (including a package's own dist/ or build/) are shown; only ALWAYS_SKIP stays skipped below it.
 */
export function insideSkippedDir(rel: string): boolean {
  return String(rel || "").replace(/\\/g, "/").split("/").some((seg) => SKIP_DIRS.has(seg));
}

export const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".psd", ".pdf", ".zip", ".gz", ".tgz", ".rar", ".7z",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".class", ".jar", ".war", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3",
  ".mp4", ".mov", ".avi", ".wav", ".flac", ".ogg", ".webm", ".sqlite", ".db", ".vsix", ".wasm", ".pyc", ".lock",
]);

export interface WalkedFile { rel: string; size: number; mtime: number }

/** Simple .gitignore support: plain names, "dir/", "*.ext" and "/rooted" patterns (no negation). */
export async function readIgnore(root: string): Promise<(rel: string, isDir: boolean) => boolean> {
  let text = "";
  try { text = await fsp.readFile(path.join(root, ".gitignore"), "utf8"); } catch { /* none */ }
  const rules = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("!"));
  const tests = rules.map((rule) => {
    const dirOnly = rule.endsWith("/");
    let r = rule.replace(/\/+$/, "");
    const rooted = r.startsWith("/") || r.includes("/");
    r = r.replace(/^\//, "");
    const re = new RegExp("^" + r.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
    return (rel: string, isDir: boolean) => {
      if (dirOnly && !isDir) return false;
      if (rooted) return re.test(rel);
      return re.test(rel.slice(rel.lastIndexOf("/") + 1));
    };
  });
  return (rel, isDir) => tests.some((t) => t(rel, isDir));
}

/**
 * Lists workspace files (skipping dependency/build folders, hidden folders except .github, ignored
 * paths and binaries), breadth-first so the first `limit` files cover the whole tree evenly.
 */
export async function walkWorkspace(root: string, limit = 20000): Promise<{ files: WalkedFile[]; truncated: boolean }> {
  const ignored = await readIgnore(root);
  const files: WalkedFile[] = [];
  let queue = [""];
  let truncated = false;
  while (queue.length) {
    const next: string[] = [];
    for (const dir of queue) {
      let entries: import("fs").Dirent[];
      try { entries = await fsp.readdir(path.join(root, dir), { withFileTypes: true }); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name) || (e.name.startsWith(".") && e.name !== ".github") || ignored(rel, true)) continue;
          next.push(rel);
        } else if (e.isFile()) {
          if (BINARY_EXT.has(path.extname(e.name).toLowerCase()) || ignored(rel, false)) continue;
          if (files.length >= limit) { truncated = true; continue; }
          try { const st = await fsp.stat(path.join(root, rel)); files.push({ rel, size: st.size, mtime: st.mtimeMs }); } catch { /* vanished */ }
        }
      }
    }
    queue = next;
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, truncated };
}

const LANGS: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript", ".js": "JavaScript", ".jsx": "JavaScript",
  ".mjs": "JavaScript", ".cjs": "JavaScript", ".py": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin",
  ".kts": "Kotlin", ".swift": "Swift", ".rb": "Ruby", ".php": "PHP", ".cs": "C#", ".cpp": "C++", ".cc": "C++", ".c": "C", ".h": "C/C++",
  ".hpp": "C++", ".dart": "Dart", ".scala": "Scala", ".vue": "Vue", ".svelte": "Svelte", ".lua": "Lua", ".ex": "Elixir", ".exs": "Elixir",
  ".sh": "Shell", ".ps1": "PowerShell", ".sql": "SQL", ".html": "HTML", ".css": "CSS", ".scss": "SCSS", ".less": "Less",
};
export const languageOf = (rel: string): string | undefined => LANGS[path.extname(rel).toLowerCase()];
export const isCode = (rel: string) => {
  const l = languageOf(rel);
  return !!l && !["HTML", "CSS", "SCSS", "Less", "SQL"].includes(l) && !/\.min\.(js|css)$/.test(rel) && !/\.d\.ts$/.test(rel);
};
