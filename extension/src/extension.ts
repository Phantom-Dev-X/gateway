import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { KairoViewProvider } from "./host/KairoViewProvider";
import { watchEditorBuffers } from "./tools/editorBuffers";
import { chatGPTConnection } from "./gateway/chatgpt";
import { deepseekConnection, createFileLogger, deepSeekAccountId, restoreDeepSeekThinking, deepSeekThinkingSnapshot, DEEPSEEK_THINKING_KEY } from "./gateway/deepseek";
import { deepseekRotator } from "./gateway/deepseek-rotation";
import { metaConnect } from "./gateway/meta-connect";
import { chromeExecutable, chromeUserDataDir, listChromeProfiles, openChromeProfile } from "./host/chromeProfiles";
import { deepseekAccounts } from "./gateway/deepseek-accounts";
import { MetaDiagnosticLog } from "./host/metaDiagnostics";
import { MetaCaptureLog } from "./host/metaCapture";
import {
  generateMetaImage, missingMetaLoginMessage, setMetaLoginCookies, verifyMetaLoginCookies,
  onMetaLoginAccepted, onMetaAuthFailure,
} from "./gateway/meta-login";
import { setImageGenerator, TOOLS } from "./tools/index";
import { anonChunkLimit, bisectAnonPrompt, lastAnonPrompt, probeAnon, probeAnonChunked, sendAnonRaw, setAnonLogger } from "./gateway/meta-anon";
import { probeAnonTurn } from "./gateway/providers/meta-anon-provider";

let provider: KairoViewProvider | undefined;

export function activate(context: vscode.ExtensionContext) {
  const version = String(context.extension?.packageJSON?.version || "");
  const metaDiagnostics = new MetaDiagnosticLog(context.globalStorageUri.fsPath, version);
  // Anonymous Meta AI failures are logged the same way Meta-bridge failures are: one line, with the
  // reason, so "it does not work" becomes "it said this".
  setAnonLogger((event, fields) => { try { metaDiagnostics.note(event, fields); } catch { /* never break a turn for a log line */ } });
  // Meta AI capture log: the bridge POSTs the raw request/DOM records here, the same way the
  // DeepSeek log records its sends. Meta AI is only understood through captures so far.
  const metaCapture = new MetaCaptureLog(context.globalStorageUri.fsPath);
  void metaCapture.start();
  context.subscriptions.push({ dispose: () => metaCapture.stop() });
  chatGPTConnection.initialize(context.globalState, context.workspaceState, context.secrets);
  // Meta AI Thinking needs the user's meta.ai cookies. They live in VS Code Secret Storage and are
  // handed to the provider through a module-level holder on activation and after every change.
  const META_LOGIN_KEY = "kairo.metaLoginCookies";
  void context.secrets.get(META_LOGIN_KEY).then((value) => setMetaLoginCookies(value || null), () => { /* no login yet */ });

  // A login the bridge (or the paste command) got accepted is saved, so it survives a reload.
  onMetaLoginAccepted((value) => {
    // Failing to persist must never break the connection that just worked.
    void context.secrets.store(META_LOGIN_KEY, value).then(undefined, () => { /* memory-only login is still usable */ });
  });

  // meta.ai sessions die every so often. When that happens the user is told once, in front of a
  // button that re-runs the grab with the same Chrome profile — no homework, no hunting.
  onMetaAuthFailure((reason) => {
    void vscode.window
      .showWarningMessage(`Meta AI login needs refreshing: ${reason}`, "Reconnect Meta AI", "Later")
      .then((pick) => { if (pick === "Reconnect Meta AI") void vscode.commands.executeCommand("kairo.connectMetaLogin"); });
  });
  // generate_image is available to every model; the picture is always drawn by Meta, which is the
  // only image generator these transports have. Without the login it fails with instructions.
  setImageGenerator((prompt, opts) => generateMetaImage(prompt, opts));
  /**
   * A DeepSeek login lives in workspaceState, which is per folder — so a different folder, a fresh
   * window or a reinstall looked like "DeepSeek is not set up" even though nothing was wrong.
   * Every saved login is mirrored into globalState and replayed on activation.
   */
  const DS_LOGIN_MIRROR = "kairo.deepseek.logins.v1";
  deepseekConnection.initialize(context.workspaceState);
  deepseekConnection.onSavedLogin = (login) => {
    try {
      const saved = context.globalState.get<Record<string, typeof login>>(DS_LOGIN_MIRROR, {});
      saved[deepSeekAccountId(login)] = login;
      void context.globalState.update(DS_LOGIN_MIRROR, saved);
    } catch { /* the workspace copy still works */ }
  };

  // DeepSeek diagnostics log: the headless window into what was sent and received.
  // Passive, clearable, never blocks a send; the token is never written to it.
  const dsLogPath = path.join(context.globalStorageUri.fsPath, "deepseek-diag", "deepseek-log.jsonl");
  deepseekConnection.logger = createFileLogger(dsLogPath);

  // Account registry: every bridge heartbeat from any Chrome profile registers its
  // account here. Accounts are peers - no boss/worker roles.
  deepseekAccounts.initialize(context.workspaceState, deepseekConnection.logger);

  // Bring the mirrored logins back before the first request: register each account again and make
  // sure the chat connection has one, so a reinstall never leaves DeepSeek unconfigured.
  try {
    const mirrored = context.globalState.get<Record<string, any>>(DS_LOGIN_MIRROR, {});
    const logins = Object.values(mirrored || {}).filter((l) => l && typeof l.token === "string" && l.token);
    for (const login of logins) { try { deepseekAccounts.upsert(login as any); } catch { /* skip one */ } }
    if (!deepseekConnection.hasLogin() && logins.length) {
      deepseekConnection.setLogin(logins[logins.length - 1] as any);
      deepseekConnection.accountId = deepseekAccounts.primaryId() || deepseekConnection.accountId;
    }
  } catch { /* first run */ }

  // Account rotation state + the shared DeepThink toggles, so a reload resumes the ring
  // where it left off instead of always restarting at profile 1.
  try { deepseekRotator.restore(context.workspaceState.get("kairo.deepseek.rotation", undefined as any)); } catch { /* */ }
  // Parked profiles (invalidated login, unsolved captcha) survive a reload: read them back from the
  // account pool, or every account would look healthy again until a turn failed on it.
  try {
    deepseekRotator.restoreBlocks(deepseekAccounts.list()
      .filter((a) => a.blocked === "captcha" || a.blocked === "token")
      .map((a) => [a.id, a.blocked as "captcha" | "token"]));
  } catch { /* */ }
  try { restoreDeepSeekThinking(context.workspaceState.get(DEEPSEEK_THINKING_KEY, undefined as any)); } catch { /* */ }
  const persistRotation = () => {
    try { void context.workspaceState.update("kairo.deepseek.rotation", deepseekRotator.export()); } catch { /* */ }
    try { void context.workspaceState.update(DEEPSEEK_THINKING_KEY, deepSeekThinkingSnapshot()); } catch { /* */ }
  };
  context.subscriptions.push({ dispose: persistRotation });
  deepseekConnection.onLogin = (login, id) => {
    try {
      deepseekAccounts.upsert(login);
      if (!deepseekConnection.accountId) deepseekConnection.accountId = id;
    } catch { /* */ }
  };
  context.subscriptions.push(vscode.commands.registerCommand("kairo.openDeepseekLog", async () => {
    try {
      fs.mkdirSync(path.dirname(dsLogPath), { recursive: true });
      if (!fs.existsSync(dsLogPath)) fs.writeFileSync(dsLogPath, "");
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(dsLogPath)));
    } catch { void vscode.window.showErrorMessage("Could not open the DeepSeek log."); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand("kairo.openMetaCaptureLog", async () => {
    try {
      await metaCapture.ensure();
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(metaCapture.file)));
    } catch { void vscode.window.showErrorMessage("Could not open the Meta AI capture log."); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand("kairo.clearMetaCaptureLog", async () => {
    try {
      await metaCapture.ensure();
      fs.writeFileSync(metaCapture.file, "");
      void vscode.window.showInformationMessage("Meta AI capture log cleared.");
    } catch { void vscode.window.showErrorMessage("Could not clear the Meta AI capture log."); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand("kairo.metaCaptureStatus", async () => {
    const st = metaCapture.status();
    void vscode.window.showInformationMessage(
      st.port
        ? `Meta AI capture listening on 127.0.0.1:${st.port} — ${st.records} record(s), ${(st.bytes / 1024).toFixed(1)} KB. Log: ${st.file}`
        : `Meta AI capture is not listening: ${st.error || "unknown reason"}.`
    );
  }));
  context.subscriptions.push(vscode.commands.registerCommand("kairo.clearDeepseekLog", () => {
    try { fs.writeFileSync(dsLogPath, ""); void vscode.window.showInformationMessage("DeepSeek log cleared."); }
    catch { void vscode.window.showErrorMessage("Could not clear the DeepSeek log."); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand("kairo.setDeepseekLogin", async () => {
    const raw = await vscode.window.showInputBox({ title: "DeepSeek login", prompt: "Paste the DeepSeek login JSON (DeepSeek bridge popup \u2192 Copy token)", ignoreFocusOut: true });
    if (!raw) return;
    try {
      const t = raw.trim();
      let parsed: any = {};
      if (t.startsWith("{")) {
        parsed = JSON.parse(t);
      } else {
        parsed = { token: t };
      }
      const token = typeof parsed.token === "string" ? parsed.token : typeof parsed.userToken === "string" ? parsed.userToken : typeof parsed.store?.userToken === "string" ? parsed.store.userToken : "";
      if (!token) throw new Error("missing token");
      const login = { token, deviceId: String(parsed.deviceId ?? parsed.xDeviceId ?? ""), hifLeim: String(parsed.hifLeim ?? parsed.xHifLeim ?? ""), shumeiDeviceId: String(parsed.shumeiDeviceId ?? ""), timezoneOffset: typeof parsed.timezoneOffset === "number" ? parsed.timezoneOffset : undefined };
      deepseekConnection.setLogin(login);
      try { deepseekAccounts.upsert(login); deepseekConnection.accountId = deepSeekAccountId(login); } catch { /* */ }
      void vscode.window.showInformationMessage("DeepSeek login saved. Kairo will send DeepSeek requests directly.");
    } catch {
      void vscode.window.showErrorMessage("Could not read that login JSON. Use the DeepSeek bridge popup's Copy token button and paste the whole JSON.");
    }
  }));

  /**
   * Tap-to-connect: open the Chrome profile signed in to meta.ai and wait for the bridge to hand
   * the login over. The profile is remembered, so after a session expires the fix is one tap —
   * pass true to choose a different profile instead.
   */
  const META_PROFILE_KEY = "kairo.metaProfile.v1";
  const runMetaConnect = async (forcePick: boolean): Promise<void> => {
    const remembered = context.globalState.get<{ name: string; dir: string }>(META_PROFILE_KEY);
    // A remembered profile can be deleted or renamed in Chrome; fall back to picking instead of
    // opening a path that no longer exists and confusing the user with a blank window.
    const rememberedUsable = !!remembered?.dir && fs.existsSync(remembered.dir);
    let chosen: { name: string; dir: string } | null = null;
    if (rememberedUsable && !forcePick) {
      chosen = remembered!;
    } else {
      const profiles = listChromeProfiles(chromeUserDataDir());
      if (profiles.length) {
        const items = profiles.map((pr) => ({
          label: pr.name,
          description: rememberedUsable && remembered!.dir === pr.dir ? `${pr.dir} · last used` : pr.dir,
          dir: pr.dir,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          title: "Select the Chrome profile signed in to meta.ai",
          ignoreFocusOut: true,
        });
        if (!picked) return;
        chosen = { name: picked.label, dir: (picked as any).dir };
      }
    }
    if (chosen) void context.globalState.update(META_PROFILE_KEY, chosen);

    // Listen first: the bridge needs Kairo up before it posts anything.
    metaConnect.startConnect((e) => {
      if (e.type === "listening") {
        void vscode.window.showInformationMessage(
          chosen
            ? `Waiting for profile "${chosen.name}". Chrome is opening at meta.ai — the bridge sends the login by itself; if it does not, press “Send this profile's login to Kairo” in that profile's Kairo Meta AI Login bridge.`
            : `Kairo is waiting on 127.0.0.1:${e.port}. Sign in to meta.ai in the browser, then press “Send this profile's login to Kairo” in the Kairo Meta AI Login bridge.`,
        );
      } else if (e.type === "connected") {
        void vscode.window.showInformationMessage("Meta AI connected ✓ The login was checked with meta.ai and saved. You can close Chrome now.");
      } else {
        void vscode.window.showWarningMessage(`Meta AI connect: ${e.message} Kairo is still waiting — sign in to meta.ai in that Chrome profile and press the bridge again.`);
      }
    });

    const chrome = chromeExecutable();
    if (chosen && chrome) {
      // openChromeProfile RETURNS null when Chrome could not be started; it does not throw. Saying
      // "Chrome is opening" then would leave the user waiting for a window that never appears.
      let opened: unknown = null;
      try { opened = openChromeProfile(chosen.dir, "https://meta.ai/?kairo_connect=1", chrome); }
      catch (e: any) { opened = null; void vscode.window.showWarningMessage(`Could not open that Chrome profile (${String(e?.message || e)}). Open meta.ai yourself and press the bridge.`); }
      if (!opened) void vscode.window.showWarningMessage(`Chrome did not open the profile “${chosen.name}”. Open meta.ai in that profile yourself — Kairo is still waiting, and the bridge will hand the login over when the page loads.`);
    } else {
      if (!chrome) void vscode.window.showWarningMessage("Chrome was not found, so open meta.ai in the browser you use and press the bridge there.");
      try { await vscode.env.openExternal(vscode.Uri.parse("https://meta.ai/")); } catch { /* the user has a browser */ }
    }
  };

  provider = new KairoViewProvider(context.extensionUri, context.globalState, context.workspaceState, context.storageUri, context.secrets, metaDiagnostics);
  context.subscriptions.push(
    watchEditorBuffers(),
    vscode.window.registerWebviewViewProvider(KairoViewProvider.viewType, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("kairo.connectChatGPT", async () => {
      const choice=await vscode.window.showWarningMessage("Connect your real Chrome profile to Kairo? Your requests, instructions, selected context and tool results are sent to ChatGPT. Existing tool approvals still apply.",{modal:true},"Choose profile");
      if(choice!=="Choose profile")return;
      try{
        const profiles=await chatGPTConnection.profiles();
        if(!profiles.length){void vscode.window.showWarningMessage("No regular Chrome profiles were found. Open Chrome normally first.");return;}
        const selected=await vscode.window.showQuickPick(profiles.map(p=>({label:p.name,description:p.id,id:p.id})),{title:"Select your signed-in Chrome profile",ignoreFocusOut:true});if(!selected)return;
        const saved=chatGPTConnection.profileConfigured(selected.id);let id:string|undefined=saved?.extensionId;
        if(saved){const reuse=await vscode.window.showQuickPick([{label:"Use saved profile pairing",value:"saved"},{label:"Set a different bridge extension ID",value:"new"}],{title:`Chrome profile: ${selected.label}`,ignoreFocusOut:true});if(!reuse)return;if(reuse.value==="new")id=undefined;}
        if(!id)id=await vscode.window.showInputBox({title:"One-time Chrome bridge setup",prompt:"Install bridge 0.2.0 in this Chrome profile and paste its Extension ID from the popup.",ignoreFocusOut:true,validateInput:v=>/^[a-p]{32}$/.test(v.trim())?undefined:"Enter the 32-letter Chrome extension ID."});if(!id)return;
        const pair=await chatGPTConnection.setupProfile(selected.id,id.trim());
        if(pair.reused){void vscode.window.showInformationMessage("Chrome profile selected. Existing Kairo chats keep their own linked profiles; new chats use this selection.");}
        else {const action=await vscode.window.showInformationMessage(`Chrome profile selected. In its Kairo bridge popup enter port ${pair.port}, then paste the pairing token. Pair each profile once.`,"Copy pairing token");
        if(action)await vscode.env.clipboard.writeText(pair.token);}
      }catch(e:any){void vscode.window.showErrorMessage(`Could not set up Chrome: ${String(e?.message||"unknown error")}`);}
    }),
    vscode.commands.registerCommand("kairo.copyChatGPTToken", async () => {
      const p=chatGPTConnection.pairing();
      if (!p) { void vscode.window.showWarningMessage("ChatGPT bridge is not running. Use Kairo: Connect ChatGPT Chrome profile first."); return; }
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
      try {
        const file = await metaDiagnostics.ensure();
        metaDiagnostics.startDetailed();
        const pick = await vscode.window.showInformationMessage(
          `Meta detailed capture is on for 10 minutes. Reproduce the problem once, then use “Kairo: Copy Meta AI diagnostic log” to put it on your clipboard. Old records make the log hard to read — “Kairo: Clear Meta AI diagnostic log” wipes them first. File: ${file}`,
          "Copy path", "Open log"
        );
        if (pick === "Copy path") await vscode.env.clipboard.writeText(file);
        if (pick === "Open log") await vscode.commands.executeCommand("kairo.openMetaDiagnostics");
      }
      catch { void vscode.window.showErrorMessage("Could not create the Meta AI diagnostic log; capture was not started."); }
    }),
    // One button that answers "is anonymous Meta AI reachable from this machine at all?" — and
    // writes the reason to the same log, so nothing has to be guessed from a toast.
    // Long anonymous turns are now sent as several messages under the guest ceiling. This proves whether
    // that actually gets a usable answer before anyone relies on it.
    vscode.commands.registerCommand("kairo.testMetaAnonChunked", async () => {
      const text = lastAnonPrompt();
      if (!text) {
        void vscode.window.showInformationMessage("There is no anonymous send to replay yet. Switch the Meta AI row to “Anonymous”, send one message, then run this again.");
        return;
      }
      const pick = await vscode.window.showWarningMessage(
        `Kairo will re-send the last anonymous prompt (${text.length.toLocaleString("en-US")} characters) ` +
        `as several messages of at most ${anonChunkLimit().toLocaleString("en-US")} characters, in one conversation. ` +
        "That text is your message plus Kairo's instructions. Continue?",
        { modal: true }, "Send it in parts",
      );
      if (pick !== "Send it in parts") return;
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Sending the turn in parts…", cancellable: false },
        () => probeAnonChunked(text),
      );
      const report = [
        `anonymous chunked turn · original ${text.length.toLocaleString("en-US")} characters · ${result.pieces} message(s) · ceiling ${anonChunkLimit()}`,
        `${result.ok ? "PASS" : "FAILED"}  ${result.kind}  ${result.detail}`,
      ].join("\n");
      metaDiagnostics.note("anon_chunked_probe", { ok: result.ok, code: result.kind, detail: result.detail });
      const shown = await vscode.window.showInformationMessage(report.split("\n")[1].slice(0, 700), "Copy report", "Open log");
      if (shown === "Copy report") await vscode.env.clipboard.writeText(report);
      if (shown === "Open log") await vscode.commands.executeCommand("kairo.openMetaDiagnostics");
    }),
    // "It is refused" is not a diagnosis. This re-sends the exact prompt that was refused, then its
    // halves, so the answer is either "size" or "this particular text" — and never a guess.
    vscode.commands.registerCommand("kairo.testMetaAnonBisect", async () => {
      const text = lastAnonPrompt();
      if (!text) {
        void vscode.window.showInformationMessage(
          "There is no anonymous send to examine yet. Switch the Meta AI row to “Anonymous”, send one message, then run this again.",
        );
        return;
      }
      const pick = await vscode.window.showWarningMessage(
        `Kairo will re-send the last anonymous prompt and then parts of it — up to 6 sends to meta.ai, each from a fresh guest. ` +
        `That text is your message plus whatever Kairo put in front of it (about ${text.length.toLocaleString("en-US")} characters). ` +
        "Nothing else leaves your computer. Continue?",
        { modal: true }, "Run the test",
      );
      if (pick !== "Run the test") return;
      // A control send ("OK") between the pieces is what separates "this text is refused" from "meta.ai
      // has stopped taking anonymous sends from this machine". Without it, a run where everything fails
      // says nothing at all — which is exactly what the first report looked like.
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Finding what meta.ai refuses…", cancellable: false },
        () => bisectAnonPrompt(text, {
          control: () => sendAnonRaw("Reply with exactly: OK"),
          pauseMs: 2500,
          maxSends: 9,
        }),
      );
      const lines = [
        `anonymous prompt bisect · original ${text.length.toLocaleString("en-US")} characters`,
        ...result.sends.map((r) => r.control
          ? `${r.ok ? "PASS   " : "REFUSED"}  ${"control".padStart(6)}        ${r.kind}  ${r.head}`
          : `${r.ok ? "PASS   " : "REFUSED"}  ${String(r.chars).padStart(6)} chars  [${r.from}–${r.to}]  ${r.kind}  ${r.head}`),
        `verdict: ${result.verdict}`,
      ];
      const report = lines.join("\n");
      metaDiagnostics.note("anon_bisect", { ok: result.sends.every((r) => r.ok), code: result.sends.filter((r) => !r.ok).length ? "refused" : "ok", detail: result.verdict.slice(0, 380) });
      const shown = await vscode.window.showInformationMessage(
        result.verdict.slice(0, 600),
        "Copy report", "Open log",
      );
      if (shown === "Copy report") await vscode.env.clipboard.writeText(report);
      if (shown === "Open log") await vscode.commands.executeCommand("kairo.openMetaDiagnostics");
    }),
    // The transport probe says "the pipe works". This one says whether KAIRO'S OWN SHORT TURN works,
    // which is the difference between a broken network and a prompt Meta will not accept.
    vscode.commands.registerCommand("kairo.testMetaAnonShort", async () => {
      const pick = await vscode.window.showInformationMessage(
        "Kairo will send ONE short message through its normal anonymous Meta AI path — the same code a chat message uses, but with no workspace files and no tools. Continue?",
        { modal: true }, "Send it",
      );
      if (pick !== "Send it") return;
      const run = (tools?: unknown[]) => vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: tools ? "Testing a short turn with the full tool list…" : "Testing a short anonymous turn…", cancellable: false },
        () => probeAnonTurn({ tools }),
      );
      const short = await run();
      metaDiagnostics.note("anon_short_turn", { ok: short.ok, code: short.kind, detail: short.detail });
      const said = await vscode.window.showInformationMessage(
        short.ok ? `Short turn works — ${short.detail}` : `Short turn failed (${short.kind}) — ${short.detail.slice(0, 400)}`,
        short.ok ? "Copy result" : "Copy result", short.ok ? "Also with the full tool list" : "Open log",
      );
      if (said === "Copy result") await vscode.env.clipboard.writeText(`${short.ok ? "ok" : short.kind}: ${short.detail}`);
      if (said === "Open log") await vscode.commands.executeCommand("kairo.openMetaDiagnostics");
      if (said === "Also with the full tool list") {
        // Same one-line request, now carrying the schemas a real turn carries: if THIS is what Meta
        // refuses, the tool list is the trigger and the fix is to trim what anonymous mode sends.
        const full = await run(TOOLS as unknown[]);
        metaDiagnostics.note("anon_short_turn_tools", { ok: full.ok, code: full.kind, detail: full.detail });
        const next = await vscode.window.showInformationMessage(
          full.ok
            ? `With the tool list it still works — ${full.detail}. So the refusal is about the size of a real prompt, not the tools.`
            : `With ${TOOLS.length} tools it fails (${full.kind}) — ${full.detail.slice(0, 400)}`,
          "Copy result", "Open log",
        );
        if (next === "Copy result") await vscode.env.clipboard.writeText(`${full.ok ? "ok" : full.kind}: ${full.detail}`);
        if (next === "Open log") await vscode.commands.executeCommand("kairo.openMetaDiagnostics");
      }
    }),
    vscode.commands.registerCommand("kairo.testMetaAnon", async () => {
      const pick = await vscode.window.showInformationMessage(
        "Kairo will send ONE anonymous request to meta.ai (no account, no cookies, no workspace content — just the word OK) and record the result. Continue?",
        { modal: true }, "Test now",
      );
      if (pick !== "Test now") return;
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Testing anonymous Meta AI…", cancellable: false },
        () => probeAnon(),
      );
      // "OK" getting through says the transport works. It says nothing about the 40 000-character
      // prompt a real turn sends, so ask about the size too — that is the difference users hit.
      if (result.ok) {
        const big = await vscode.window.showInformationMessage(
          `Short test passed (${result.detail}). Meta also refuses long guest prompts more often than short ones. ` +
          "Test a realistic one — about 40 000 characters of ordinary text, one message, no workspace content?",
          "Test a long prompt", "No thanks",
        );
        if (big === "Test a long prompt") {
          const large = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Testing anonymous Meta AI with a long prompt…", cancellable: false },
            () => probeAnon(120_000, { chars: 40_000 }),
          );
          const copy = await vscode.window.showInformationMessage(
            large.ok
              ? `Long prompt also works: ${large.detail}. So the refusal you saw is about the content of that particular turn, not its size.`
              : `Long prompt failed (${large.kind}): ${large.detail.slice(0, 400)}`,
            "Copy result", "Open log",
          );
          if (copy === "Copy result") await vscode.env.clipboard.writeText(`${large.ok ? "ok" : large.kind}: ${large.detail}`);
          if (copy === "Open log") await vscode.commands.executeCommand("kairo.openMetaDiagnostics");
          metaDiagnostics.note("anon_probe_shown", { ok: large.ok, code: large.kind, detail: large.detail });
        }
      }
      const file = await metaDiagnostics.ensure().catch(() => "");
      const actions = result.ok ? ["Copy result"] : ["Copy result", "Open log"];
      const shown = await vscode.window.showInformationMessage(
        result.ok ? `Anonymous Meta AI works: ${result.detail}` : `Anonymous Meta AI failed (${result.kind}): ${result.detail.slice(0, 300)}`,
        ...actions,
      );
      if (shown === "Copy result") await vscode.env.clipboard.writeText(`${result.ok ? "ok" : result.kind}: ${result.detail}`);
      if (shown === "Open log") await vscode.commands.executeCommand("kairo.openMetaDiagnostics");
      if (file) metaDiagnostics.note("anon_probe_shown", { ok: result.ok, code: result.kind, detail: result.detail });
    }),
    vscode.commands.registerCommand("kairo.stopMetaDetailedDiagnostics", () => {
      metaDiagnostics.stopDetailed();
      void vscode.window.showInformationMessage("Meta detailed capture stopped. The log remains on your computer until you remove it.");
    }),
    // Clear first, reproduce second: then the log is one neat list and nothing else.
    vscode.commands.registerCommand("kairo.clearMetaDiagnostics", async () => {
      try {
        const file = await metaDiagnostics.ensure();
        const before = await fs.promises.readFile(file, "utf8").catch(() => "");
        const count = before.split("\n").filter(Boolean).length;
        await fs.promises.writeFile(file, "", { encoding: "utf8", mode: 0o600 });
        await fs.promises.rm(`${file}.previous`, { force: true }).catch(() => undefined);
        void vscode.window.showInformationMessage(`Meta AI diagnostic log cleared (${count} record(s) removed). Start the capture, reproduce the problem once, then copy it.`);
      } catch { void vscode.window.showErrorMessage("Could not clear the Meta AI diagnostic log."); }
    }),
    vscode.commands.registerCommand("kairo.copyMetaDiagnosticsPath", async () => {
      try { const file = await metaDiagnostics.ensure(); await vscode.env.clipboard.writeText(file); void vscode.window.showInformationMessage(`Log path copied: ${file}`); }
      catch { void vscode.window.showErrorMessage("Could not read the Meta AI diagnostic log path."); }
    }),
    // The whole point of the log is being able to show it to someone: one command puts the newest
    // records on the clipboard, so no file hunting and no knowledge of paths needed.
    vscode.commands.registerCommand("kairo.copyMetaDiagnostics", async () => {
      try {
        const file = await metaDiagnostics.ensure();
        const text = await fs.promises.readFile(file, "utf8").catch(() => "");
        const lines = text.split("\n").filter(Boolean);
        if (!lines.length) { void vscode.window.showInformationMessage(`The log is empty. Start “Kairo: Start Meta AI detailed diagnostics”, reproduce the problem, then copy again. File: ${file}`); return; }
        const tail = lines.slice(-300).join("\n");
        await vscode.env.clipboard.writeText(tail);
        void vscode.window.showInformationMessage(`Copied the last ${Math.min(300, lines.length)} log record(s) to the clipboard — paste them into the chat. Full file: ${file}`);
      } catch { void vscode.window.showErrorMessage("Could not copy the Meta AI diagnostic log."); }
    }),
    vscode.commands.registerCommand("kairo.openMetaDiagnostics", async () => {
      try {
        const file = await metaDiagnostics.ensure();
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
        void vscode.window.setStatusBarMessage(`Meta AI log: ${file}`, 8000);
      } catch { void vscode.window.showErrorMessage("Could not open the Meta AI diagnostic log."); }
    }),
    vscode.commands.registerCommand("kairo.setMetaBridgeToken", async () => {
      const value = await vscode.window.showInputBox({ title: "Kairo: Meta AI bridge token", prompt: "Enter the same token used in KAIRO_BRIDGE_TOKEN. It is stored in VS Code Secret Storage.", password: true, ignoreFocusOut: true, validateInput: (v) => /^[A-Za-z0-9_-]{43,128}$/.test(v) ? undefined : "Use 43–128 base64url characters (A–Z, a–z, 0–9, _ or -)." });
      if (value !== undefined) { await context.secrets.store("kairo.metaBridgeToken", value); void vscode.window.showInformationMessage("Kairo Meta AI bridge token saved."); }
    }),
    vscode.commands.registerCommand("kairo.connectMetaLogin", async () => runMetaConnect(false)),
    vscode.commands.registerCommand("kairo.connectMetaLoginPick", async () => runMetaConnect(true)),
    vscode.commands.registerCommand("kairo.setMetaLogin", async () => {
      const value = await vscode.window.showInputBox({
        title: "Kairo: Set Meta AI cookies",
        prompt:
          "Sign in at meta.ai in a browser (a throwaway Meta account, not your main one), open DevTools, " +
          "and copy the whole Cookie request header. It must contain datr and ecto_1_sess. Stored in VS Code " +
          "Secret Storage; nothing you send from Kairo is private — it lands in that account's history.",
        password: true, ignoreFocusOut: true,
        validateInput: (v) => {
          const has = (name: string) => new RegExp(`(^|[;\\s"'{])${name}\\s*=`, "i").test(v || "");
          if (!has("datr")) return "No `datr` cookie found. Copy the full Cookie header from a signed-in meta.ai tab.";
          if (!has("ecto_1_sess")) return "No `ecto_1_sess` cookie found. That is the session — sign in on meta.ai first.";
          return undefined;
        },
      });
      if (value === undefined) return;
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Checking the meta.ai login…" },
        async () => {
          const result = await verifyMetaLoginCookies(value);
          if (!result.ok) {
            void vscode.window.showErrorMessage(`Meta AI login not saved: ${result.error}`);
            return;
          }
          await context.secrets.store(META_LOGIN_KEY, value.trim());
          setMetaLoginCookies(value.trim());
          void vscode.window.showInformationMessage("Meta AI login saved. Pick “Meta AI Thinking” in the model list.");
        });
    }),
    vscode.commands.registerCommand("kairo.checkMetaLogin", async () => {
      const value = await context.secrets.get(META_LOGIN_KEY);
      if (!value) { void vscode.window.showWarningMessage(missingMetaLoginMessage()); return; }
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Checking the meta.ai login…" },
        async () => {
          const result = await verifyMetaLoginCookies(value);
          if (result.ok) void vscode.window.showInformationMessage("Meta AI login is working.");
          else void vscode.window.showErrorMessage(`Meta AI login: ${result.error}`);
        });
    }),
    vscode.commands.registerCommand("kairo.clearMetaLogin", async () => {
      await context.secrets.delete(META_LOGIN_KEY);
      setMetaLoginCookies(null);
      void vscode.window.showInformationMessage("Meta AI login removed from this computer.");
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
