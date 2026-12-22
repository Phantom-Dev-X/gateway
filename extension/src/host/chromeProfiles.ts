/**
 * Chrome profile discovery + launching for the multi-account link wizard (Batch 3).
 *
 * One Chrome profile = one DeepSeek account. The wizard opens each profile's DeepSeek
 * page one at a time; the bridge in that profile posts the login, the account links
 * (with the profile's name as its label), and the bridge closes that window so the
 * next profile can open — the full auto loop the user asked for, with a manual
 * "Next" fallback in the UI.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, ChildProcess } from "child_process";

export interface ChromeProfile {
  /** The --profile-directory value, e.g. "Profile 2" or "Default". */
  dir: string;
  /** The friendly name the user gave the profile in Chrome ("Main", "Worker 1"…). */
  name: string;
}

/** Where Chrome keeps its profiles on this OS (injectable for tests). */
export function chromeUserDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(base, "Google", "Chrome", "User Data");
  }
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Google", "Chrome");
  return path.join(home, ".config", "google-chrome");
}

/** All Chrome profiles on this machine, in numeric order (Default first), with their names. */
export function listChromeProfiles(userDataDir: string | null): ChromeProfile[] {
  if (!userDataDir) return [];
  let entries: string[];
  try {
    if (!fs.existsSync(userDataDir)) return [];
    entries = fs.readdirSync(userDataDir);
  } catch { return []; }
  const dirs = entries.filter((d) => d === "Default" || /^Profile \d+$/.test(d)).sort((a, b) => {
    const na = a === "Default" ? 0 : parseInt(a.replace("Profile ", ""), 10);
    const nb = b === "Default" ? 0 : parseInt(b.replace("Profile ", ""), 10);
    return na - nb;
  });
  // Chrome keeps the human name twice: `Local State → profile.info_cache[dir].name` is the one the
  // profile switcher shows, and `<dir>/Preferences → profile.name` usually agrees. Ten profiles all
  // reading "Default / Profile 1 / Profile 2" means both reads failed, so the folder name is the
  // last resort — never the first, because folder names say nothing about which account is inside.
  let infoCache: Record<string, { name?: string }> = {};
  try {
    infoCache = JSON.parse(fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"))?.profile?.info_cache || {};
  } catch { /* older Chrome, or unreadable while running */ }
  const out: ChromeProfile[] = [];
  for (const dir of dirs) {
    let name = "";
    const cached = infoCache[dir]?.name;
    if (typeof cached === "string" && cached.trim()) name = cached.trim();
    if (!name) {
      try {
        const pref = JSON.parse(fs.readFileSync(path.join(userDataDir, dir, "Preferences"), "utf8"));
        if (pref?.profile?.name) name = String(pref.profile.name).trim();
      } catch { /* keep looking */ }
    }
    out.push({ dir, name: name || dir });
  }
  return out;
}

/** Find the Chrome executable (injectable candidates for tests). */
export function chromeExecutable(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir(), candidates?: string[]): string | null {
  const list = candidates || (platform === "win32"
    ? [
        path.join(env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        path.join(env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
        path.join(env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"]);
  return list.find((c) => { try { return fs.existsSync(c); } catch { return false; } }) || null;
}

/**
 * Open one profile's window at `url`. Returns null when Chrome was not found OR could not be
 * started — it never throws for that, so callers must check the result before telling the user a
 * window is opening.
 */
export function openChromeProfile(profileDir: string, url: string, chromePath?: string | null): ChildProcess | null {
  const exe = chromePath === undefined ? chromeExecutable() : chromePath;
  if (!exe) return null;
  try {
    const child = spawn(exe, [`--profile-directory=${profileDir}`, url], { detached: true, stdio: "ignore" });
    try { child.unref(); } catch { /* */ }
    return child;
  } catch { return null; }
}

/**
 * Link-session bookkeeping: during the wizard, each profile's pairing shows up as a
 * NEW account id. `observe` returns the id the first time it is seen, null afterwards
 * (heartbeats repeat every few seconds).
 */
export class LinkSession {
  private seen = new Set<string>();
  constructor(known: Iterable<string> = []) {
    for (const k of known) this.seen.add(k);
  }
  observe(accountId: string | null | undefined): string | null {
    const id = String(accountId || "");
    if (!id || this.seen.has(id)) return null;
    this.seen.add(id);
    return id;
  }
}
