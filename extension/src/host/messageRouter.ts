import * as vscode from "vscode";
import type { FromWebview } from "../shared/protocol";
import { GATEWAY_MODES } from "../shared/protocol";
import { isGatewayModel } from "../shared/models";
import { isFinalizeCommand } from "../agent/plan";
import { chatGPTConnection } from "../gateway/chatgpt";
import { deepseekConnection } from "../gateway/deepseek";
import { deepseekAccounts } from "../gateway/deepseek-accounts";
import { setMetaThinking } from "../gateway/meta-anon";
import { LinkSession } from "./chromeProfiles";
import * as config from "./config";
import type { KairoViewProvider } from "./KairoViewProvider";

export async function routeMessage(host: KairoViewProvider, msg: FromWebview) {
  // This router is the only boundary that knows the view provider implementation.
  // The class owns state; feature helpers remain in their services.
  const self: any = host;
  switch (msg.type) {
    case "ready": {
      const state = await self.gateway.getState();
      if (state?.mode && GATEWAY_MODES.includes(state.mode)) self.mode = state.mode;
      self.postInit();
      if (self.map) { await self.map.ready; self.post({ type: "mapState", ...self.map.view() }); }
      self.post({ type: "planCleared" });
      self.sendChatState();
      void self.refreshStatus();
      void self.supabase.handle({ action: "refresh" });
      break;
    }
    case "supabase": await self.supabase.handle(msg); break;
    case "mapAnalyze":
      if (!self.map) { self.post({ type: "toast", text: "Open a workspace folder to map it" }); break; }
      void self.map.analyze();
      break;
    case "mapExport": await self.map?.exportMap(); break;
    case "mapOpen": await self.map?.openMap(); break;
    case "send": {
      const s = self.cur;
      const text = String(msg.text ?? "");
      const attachments = [...(msg.attachments || [])];
      if (isGatewayModel(msg.model)) self.model = msg.model;
      // Typing "finalize" / "finalize the plan" does what the Finalize Plan button does.
      if (s.loop.hasDraft && !s.loop.isBusy && isFinalizeCommand(text)) {
        self.post({ type: "finalizeFromChat" });
        void s.loop.finalizePlan(self.model);
        break;
      }
      // A plan waiting for a choice must be answered on its card (Finalize, Keep discussing, Approve…).
      if (s.loop.awaitingPlanDecision && !self.running(s)) { self.postFrom(s, { type: "chatEnd", error: "Please choose an option on the plan first (Finalize, Keep discussing, or Approve)." }); return; }
      if (!vscode.workspace.workspaceFolders?.length) { self.postFrom(s, { type: "chatEnd", error: "Open a workspace folder first." }); return; }
      const mode = self.mode;
      // Busy here, or a Build message while another chat changes files: it waits in the queue.
      if (self.running(s) || self.queue.some((q: any) => q.chatId === s.chatId) || (mode === "build" && self.writerBlocked(s.chatId))) {
        await self.askQueue(s, text, attachments, self.model, mode);
        break;
      }
      await self.startSend(s, text, attachments, self.model, mode);
      break;
    }
    case "queueRemove": {
      const before = self.queue.length;
      self.queue = self.queue.filter((q: any) => q.id !== msg.id);
      if (self.queue.length !== before) { self.saveQueue(); self.post({ type: "toast", text: "Removed from the queue" }); }
      self.postQueue();
      self.postChatList();
      break;
    }
    case "queueEdit": {
      // Editing takes the message out of the queue and puts it back in the message box.
      const item = self.queue.find((q: any) => q.id === msg.id);
      if (!item) break;
      self.queue = self.queue.filter((q: any) => q.id !== msg.id);
      self.saveQueue();
      if (item.chatId !== self.chats.current().id && self.chats.get(item.chatId)) { self.chats.select(item.chatId, self.keepChat); self.sendChatState(); }
      self.postQueue();
      self.postChatList();
      if (item.kind === "send") self.giveBack(item.text, item.attachments);
      break;
    }
    case "rewind": await self.rewind(msg.turnId, msg.point === "after" ? "after" : "before", msg.mode === "chat" || msg.mode === "files" ? msg.mode : "both"); break;
    case "restoreCheckpoint": await self.restoreCheckpoint(String(msg.cpId)); break;
    case "listChanges": await self.sendChanges(msg.scope === "workspace" ? "workspace" : "chat"); break;
    case "getDiff": await self.sendDiff(Array.isArray(msg.ids) ? msg.ids.map(String) : [], String(msg.path), String(msg.title || "")); break;
    case "openNativeDiff":
      try { await self.history?.openNativeDiff(Array.isArray(msg.ids) ? msg.ids.map(String) : [], String(msg.path)); }
      catch (err: any) { self.post({ type: "toast", text: String(err?.message || err) }); }
      break;
    case "revertChanges": await self.revertChanges(Array.isArray(msg.ids) ? msg.ids.map(String) : [], String(msg.label || "these changes").slice(0, 120)); break;
    case "clearUndoHistory": {
      if (!self.history || !self.guardIdle("clearing undo history")) break;
      const ok = await vscode.window.showWarningMessage("Clear undo history?", { modal: true, detail: "All restore points up to now are sealed: files can no longer be restored to them (chat rewind still works). Stored file versions are deleted to free space." }, "Clear");
      if (ok !== "Clear") break;
      const res = await self.history.clearUndoHistory();
      self.post({ type: "toast", text: `Undo history cleared (${res.sealedCheckpoints} restore points)` });
      self.postTurns();
      await self.sendChanges("chat");
      break;
    }
    case "taskComplete": await self.completeTask(); break;
    case "resumeTurn": await self.resumeTurn(); break;
    case "markReviewed": {
      if (!self.history || !Array.isArray(msg.ids)) break;
      const n = self.history.changes.markReviewed(msg.ids.map(String));
      if (n) self.post({ type: "toast", text: `Marked ${n} change${n === 1 ? "" : "s"} reviewed` });
      await self.sendChanges(msg.scope === "workspace" ? "workspace" : "chat");
      break;
    }
    case "chatgptProfile": await vscode.commands.executeCommand("kairo.connectChatGPT"); break;
    case "metaConnect": await vscode.commands.executeCommand("kairo.connectMetaLogin"); break;
    case "chatgptConnect":
    case "chatgptFresh": {
      const s=self.cur;if(self.running(s)||self.chatgptConnecting.has(s.chatId)){self.post({type:"toast",text:"Wait for this Kairo chat to finish first."});break;}
      if(!chatGPTConnection.configured()){
        const go=await vscode.window.showWarningMessage("First, choose the Chrome profile Kairo should use.",{modal:true,detail:"One-time setup; you can change it later with Kairo: Connect ChatGPT Chrome profile."},"Choose profile");
        if(go!=="Choose profile")break;
        await vscode.commands.executeCommand("kairo.connectChatGPT");
        if(!chatGPTConnection.configured())break;
      }
      if(msg.type==="chatgptFresh"){
        const choice=await vscode.window.showWarningMessage("Start a fresh ChatGPT conversation for this Kairo chat?",{modal:true,detail:"First inspect the old ChatGPT conversation for any uncertain send. The old chat and its drafts are not deleted. Kairo will send a short connection-check message to the new chat."},"I checked — start fresh");
        if(choice!=="I checked — start fresh")break;
      }
      if(self.chatgptConnecting.has(s.chatId))break;
      self.chatgptConnecting.add(s.chatId);
      const controller=new AbortController();self.chatgptAborts.set(s.chatId,controller);self.postChatgptState();
      self.postFrom(s,{type:"notice",caption:"ChatGPT connection",text:msg.type==="chatgptFresh"?"Opening a new ChatGPT chat and sending a short connection check…":"Connecting this Kairo chat to its ChatGPT conversation…"});
      try{
        // Persist the empty Kairo chat before any seed can be sent, so its
        // conversation link is not orphaned by New chat or a restart.
        const chat=self.chats.get(s.chatId);if(!chat)throw Error("This Kairo chat no longer exists. Nothing was sent.");
        chat.chatgptLinked=true;await self.chats.save();self.postChatList();
        const result=await chatGPTConnection.control(s.chatId,msg.type==="chatgptFresh"?"fresh":"connect",controller.signal);
        if(result.status==="uncertain"){
          const response=await vscode.window.showWarningMessage("A previous ChatGPT send may have occurred.",{modal:true,detail:result.pathKnown?"The saved chat was opened in Chrome. Inspect it for the message and reply before allowing another send. Nothing will be resent automatically.":"The previous chat URL could not be recovered. Inspect ChatGPT history; use Start fresh only after checking. Nothing will be resent automatically."},...(result.pathKnown?["I checked the chat"]:[]));
          if(response==="I checked the chat")await chatGPTConnection.control(s.chatId,"ack");
          else break;
        }
        self.postFrom(s,{type:"notice",caption:"ChatGPT connected",text:"This Kairo chat is linked to its own ChatGPT conversation and saved Chrome profile."});
      }catch(e:any){
        if(e?.code==="CANCELLED")void vscode.window.showInformationMessage("ChatGPT connection stopped. If a message was already sent to Chrome, inspect that ChatGPT chat before connecting again.");
        else void vscode.window.showErrorMessage(`ChatGPT connection: ${String(e?.message||e)}`);
      }
      finally{self.chatgptConnecting.delete(s.chatId);self.chatgptAborts.delete(s.chatId);self.postChatgptState();}
      break;
    }
    case "chatgptStop": {
      const c=self.chatgptAborts.get(self.cur.chatId);
      if(c){c.abort();self.post({type:"toast",text:"Stopping the ChatGPT connection attempt…"});}
      break;
    }
    case "stop": self.cur.loop.stop(); break;
    case "newChat": self.newChat(); break;
    case "listChats": self.postChatList(); break;
    case "openChat": {
      // Never blocked: a chat that is working keeps working in the background.
      if (msg.id === self.chats.current().id) { self.sendChatState(); break; }
      const selected = self.chats.select(msg.id, self.keepChat);
      if (!selected) { void vscode.window.showErrorMessage("That chat could not be found."); break; }
      self.session(selected.id);
      self.sendChatState();
      self.saveChats();
      self.dropIdleSessions();
      break;
    }
    case "deleteChat": {
      const s = self.sessions.get(msg.id);
      if (s && (self.running(s) || s.loop.hasPausedStage)) { void vscode.window.showWarningMessage("That chat is still working (or has a paused plan). Open it and stop it first, then delete it."); break; }
      const selected = self.chats.list(self.keepChat).find((c: any) => c.id === msg.id);
      if (!selected) break;
      const queued = self.queue.filter((q: any) => q.chatId === msg.id).length;
      const answer = await vscode.window.showWarningMessage(`Delete “${selected.title}”? This cannot be undone.`, { modal: true, ...(queued ? { detail: `Its ${queued} queued message${queued === 1 ? "" : "s"} will be removed too.` } : {}) }, "Delete");
      if (answer !== "Delete") break;
      self.queue = self.queue.filter((q: any) => q.chatId !== msg.id);
      self.saveQueue();
      if (s) { s.loop.dispose(); self.sessions.delete(msg.id); }
      // The transports keep one client, conversation and socket per chat: a deleted chat must not
      // keep them (nor its images) alive for the rest of the session.
      self.gateway.forgetChat(msg.id);
      deepseekConnection.forgetChat(msg.id);
      self.chats.delete(msg.id);
      void self.history?.archive.deleteChat(msg.id);
      self.session(self.chats.current().id);
      self.sendChatState();
      self.saveChats();
      break;
    }
    case "setModel":
      if (!isGatewayModel(msg.model)) break;
      self.model = msg.model;
      if (msg.model === "CHATGPT") self.post({ type: "notice", caption: "Experimental ChatGPT", text: "Requests, instructions and selected content go to ChatGPT through your chosen Chrome tab. Tool permissions still apply. Use Chrome profile for one-time pairing, then Connect / refresh ChatGPT for this chat. No automatic model fallback." });
      if (msg.model === "META") self.post({ type: "notice", caption: "Experimental Meta AI", text: "Requests, instructions and recent tool results are sent to Meta over WhatsApp. Older context may be omitted and WhatsApp history may be unrelated. Avoid secrets. Reviews and staged execution are unavailable; free API is not used as a fallback." });
      if (msg.model === "DEEPSEEK") self.post({ type: "notice", caption: "Experimental DeepSeek", text: "Requests, instructions and tool results are sent to DeepSeek's web service with your account. Use the DeepThink toggle to control reasoning per request. Set up once with the command “Kairo: Set DeepSeek login”. No automatic model fallback." });
      await config.saveDefaultModel(msg.model).catch(() => undefined);
      self.post({ type: "model", model: self.model });
      break;
    case "deepseekThink": {
      const s = self.cur;
      deepseekConnection.setThinking(s.chatId, !!msg.enabled);
      self.post({ type: "notice", caption: `DeepThink ${msg.enabled ? "on" : "off"}`, text: `DeepSeek DeepThink is ${msg.enabled ? "on for this chat" : "off for this chat"}. It applies to your next requests in this chat.` });
      break;
    }
    case "metaThink": {
      const s = self.cur;
      setMetaThinking(s.chatId, !!msg.enabled);
      self.post({ type: "notice", caption: `Meta AI ${msg.enabled ? "Thinking" : "Instant"}`, text: `Meta AI is in ${msg.enabled ? "Thinking mode for this chat: it reasons before answering, which usually adds 3-4 seconds. Meta does not return that reasoning when it answers in Kairo's JSON contract, so the reasoning pane may stay empty - the answer is the evidence." : "Instant mode for this chat: faster, no reasoning step"}. It applies to your next requests.` });
      break;
    }
    case "dsAccountSolved": {
      self.dsMarkSolved(String((msg as any).accountId || ""));
      break;
    }
    case "dsAccountToken": {
      // Async: the token is tested against DeepSeek before the profile rejoins.
      void self.dsAddToken(String((msg as any).accountId || ""), String((msg as any).token || ""));
      break;
    }
    case "dsLinkGet":
      self.postDsLinkState();
      break;
    case "dsLinkStart": {
      const selections = Array.isArray(msg.selections) ? msg.selections : [];
      const queue = selections
        .filter((x: any) => x && typeof x.dir === "string")
        .map((x: any) => ({ dir: String(x.dir), name: String(x.name || x.dir) }));
      if (!queue.length) { self.post({ type: "notice", caption: "Link profiles", text: "Pick at least one profile to link." }); break; }
      self.dsLink = {
        queue, i: 0, current: null,
        session: new LinkSession(deepseekAccounts.list().map((a) => a.id)),
        progress: [`Linking ${queue.length} profile(s) \u2014 keep other Chrome windows closed so the right one pairs.`],
        busy: true,
      };
      deepseekConnection.ensureListening();
      self.dsLinkAdvance();
      break;
    }
    case "dsLinkNext": {
      const link = self.dsLink;
      if (!link) break;
      if (link.current) link.progress.push(`Skipped waiting for "${link.current.name}" \u2014 tap Next after it links (or re-open it).`);
      link.current = null;
      self.dsLinkAdvance();
      break;
    }
    case "dsLinkToken": {
      const raw = String(msg.token || "").trim();
      if (!raw) break;
      try {
        let parsed: any = {};
        if (raw.startsWith("{")) parsed = JSON.parse(raw);
        else parsed = { token: raw };
        const token = typeof parsed.token === "string" ? parsed.token
          : typeof parsed.userToken === "string" ? parsed.userToken
          : typeof parsed.store?.userToken === "string" ? parsed.store.userToken : "";
        if (!token) throw new Error("missing token");
        // Verified against DeepSeek before it joins the ring (same rule as a panel paste).
        void self.dsLinkTokenPasted({
          token,
          deviceId: String(parsed.deviceId ?? parsed.xDeviceId ?? ""),
          hifLeim: String(parsed.hifLeim ?? parsed.xHifLeim ?? ""),
          shumeiDeviceId: String(parsed.shumeiDeviceId ?? ""),
          timezoneOffset: typeof parsed.timezoneOffset === "number" ? parsed.timezoneOffset : undefined,
        });
      } catch {
        self.post({ type: "notice", caption: "Token not accepted", text: "Open the Kairo bridge popup in that profile, press Copy token, and paste the whole value here (the login JSON also works)." });
      }
      break;
    }
    case "dsLinkStop": {
      if (self.dsLink) self.dsLink.progress.push("Stopped.");
      self.dsLink = null;
      deepseekConnection.autoCloseNext = false;
      self.postDsLinkState();
      break;
    }
    case "deepseekConnect":
      if (deepseekConnection.isConnecting()) {
        deepseekConnection.stopConnect();
        self.post({ type: "notice", caption: "DeepSeek connect", text: "Stopped waiting for Chrome. You can try again, or use the command “Kairo: Set DeepSeek login” to paste the login manually." });
        break;
      }
      deepseekConnection.startConnect((stx) => {
        if (stx.type === "listening") self.post({ type: "notice", caption: "Connecting to DeepSeek", text: "Chrome is opening. Log in to chat.deepseek.com there (the DeepSeek bridge 0.3 sends the login over automatically). This panel will say connected — then you can close Chrome." });
        if (stx.type === "connected") self.post({ type: "notice", caption: "DeepSeek connected ✓", text: "Login received from Chrome. You can close Chrome now — Kairo talks to DeepSeek directly." });
        if (stx.type === "error") self.post({ type: "notice", caption: "DeepSeek connect", text: `Could not listen for the login (${stx.message}). Use the command “Kairo: Set DeepSeek login” instead.` });
      });
      try { await vscode.env.openExternal(vscode.Uri.parse("https://chat.deepseek.com/")); } catch { /* */ }
      break;
    case "setMode": {
      if (!GATEWAY_MODES.includes(msg.mode)) break;
      self.mode = msg.mode;
      self.post({ type: "state", mode: self.mode });
      // A running request keeps the mode it started with; the switch is pointed out to the model next time.
      if (self.running(self.cur)) self.post({ type: "toast", text: `${msg.mode[0].toUpperCase()}${msg.mode.slice(1)} mode applies from your next message — Kairo is finishing the current one` });
      if (!(await self.gateway.setMode(msg.mode))) self.post({ type: "toast", text: "Could not sync the mode with the gateway" });
      break;
    }
    case "setPermission": await self.changePermission(msg.key, msg.value === true); break;
    case "setTextSize": {
      try { await config.setTextSize(msg.key, msg.value); }
      catch (e: any) { self.post({ type: "toast", text: `Could not save the text size: ${e?.message || e}` }); }
      self.post({ type: "textSizes", textSizes: config.textSizes() });
      break;
    }
    case "stopCommand": {
      self.cur.loop.stopCommand(msg.callId);
      break;
    }
    case "approve": {
      const s = self.cur;
      const scope = msg.scope === "session" ? "session" : msg.scope === "project" ? "project" : "once";
      const feedback = typeof msg.feedback === "string" ? msg.feedback.trim().slice(0, 6000) : undefined;
      s.loop.approve(msg.callId, msg.approved, scope, feedback);
      self.keepUserAction(s, { kind: "approve", callId: msg.callId, approved: msg.approved, scope, ...(feedback ? { feedback } : {}) });
      break;
    }
    case "answer": {
      const s = self.cur;
      const answer = String(msg.answer ?? "");
      s.loop.answer(msg.callId, answer);
      self.keepUserAction(s, { kind: "answer", callId: msg.callId, answer });
      break;
    }
    case "planDecision": {
      const s = self.cur;
      s.loop.decidePlan(msg.callId, msg.approved, msg.feedback);
      self.keepUserAction(s, { kind: "planDecision", callId: msg.callId, approved: msg.approved, ...(msg.feedback ? { feedback: msg.feedback } : {}) });
      break;
    }
    case "review": if (typeof msg.callId === "string") void self.cur.loop.review(msg.callId); break;
    case "holdApproval": if (typeof msg.callId === "string") self.cur.loop.holdApproval(msg.callId); break;
    case "attachActiveFile": self.attachActiveFile(); break;
    case "attachDropped": await self.attachPath(msg.path); break;
    case "voice": await self.voice(msg.action); break;
    case "loadImages": {
      const ids = (Array.isArray(msg.ids) ? msg.ids : []).map(String).filter((id) => /^image_[a-f0-9]{64}$/.test(id)).slice(0, 8);
      const images: { id: string; dataUrl: string }[] = [];
      for (const id of ids) { const dataUrl = await self.gateway.imageDataUrl(id); if (dataUrl) images.push({ id, dataUrl }); }
      self.post({ type: "imagesLoaded", key: String(msg.key || ""), images });
      break;
    }
    case "attachImage": {
      const chosen = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: "Attach" });
      if (chosen) for (const uri of chosen) await self.attachPath(uri.fsPath);
      break;
    }
    case "persistHistory": {
      const chat = self.chats.get(msg.id);
      if (!chat || !Array.isArray(msg.entries)) break;
      self.chats.setEntries(msg.id, msg.entries);
      // Where the running request starts in the transcript (for playing it back later).
      const s = self.sessions.get(msg.id);
      if (s?.run && !s.run.inherited && msg.runFrom && msg.runFrom.runId === s.run.id) s.run.from = Math.max(0, Math.min(msg.runFrom.index, msg.entries.length));
      // Events played back are now drawn and saved as normal transcript entries.
      if (msg.replayed && chat.pending?.id === msg.replayed) delete chat.pending;
      self.saveChats();
      break;
    }
    case "discussPlan": {
      const s = self.cur;
      const result = await s.loop.discussPlan(msg.keepChanges === true);
      if (result.ok) { const snap = s.loop.conversationSnapshot(); self.chats.setConversation(s.chatId, snap.messages, snap.imageRefs); self.saveChats(); }
      self.post({ type: "discussPlanResult", ...result });
      self.scheduleChatList();
      self.pumpQueue();
      break;
    }
    case "revisePlan": {
      // "Tell Kairo…" on the plan card / stage plan screen: reopen the plan with its current
      // content and send the user's instruction straight away, so Kairo revises the plan in one
      // go and shows the complete revised draft again (no Keep discussing step first).
      const s = self.cur;
      const text = String(msg.text ?? "").trim().slice(0, 8000);
      if (!text) break;
      if (self.running(s)) { self.post({ type: "toast", text: "Kairo is still working in this chat. Wait until it stops." }); break; }
      if (!vscode.workspace.workspaceFolders?.length) { self.post({ type: "toast", text: "Open a workspace folder first." }); break; }
      const result = await s.loop.discussPlan(false, true);
      if (!result.ok) { self.post({ type: "toast", text: result.message }); break; }
      self.post({ type: "discussPlanResult", ok: true, message: "", implicit: true });
      await self.startSend(s, text, [], self.model, "plan");
      break;
    }
    case "finalizePlan":
      if (isGatewayModel(msg.model)) self.model = msg.model;
      void self.cur.loop.finalizePlan(self.model);
      break;
    case "executePlan": {
      const s = self.cur;
      if (self.running(s)) { self.post({ type: "planNotStarted", text: "Kairo is still working in this chat." }); break; }
      if (isGatewayModel(msg.model)) self.model = msg.model;
      const stageModels = Array.isArray(msg.stageModels) ? msg.stageModels.filter(isGatewayModel) : undefined;
      if (self.writerBlocked(s.chatId)) {
        const writer = self.titleOf(self.writerId!) || "another chat";
        const pick = await vscode.window.showInformationMessage(`Another chat (“${writer}”) is changing files. Only one chat changes files at a time.`, { modal: true, detail: "Queue the plan: it starts by itself when that chat finishes. Before it starts, Kairo checks whether that chat changed any file the plan relies on, and offers to rethink the plan if it did." }, "Queue the plan");
        if (!pick) { self.post({ type: "planNotStarted" }); break; }
        self.enqueue({ chatId: s.chatId, kind: "executePlan", text: `Carry out the plan: ${self.planTitle(s)}`, attachments: [], model: self.model, mode: "build", ...(stageModels ? { stageModels } : {}) });
        self.post({ type: "planNotStarted", text: "Queued — the plan starts by itself when the other chat finishes." });
        break;
      }
      await self.startPlan(s, self.model, stageModels);
      break;
    }
    case "openFile": await self.openFile(msg.path, msg.line, msg.endLine); break;
    case "openLink": {
      // Model answers are untrusted text: only real web links reach the browser. A `command:` URI
      // would run a VS Code command, and `file:`/`vscode:` are not things a chat link should open.
      let url: URL | null = null;
      try { url = new URL(String(msg.url || "")); } catch { url = null; }
      if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
        self.post({ type: "toast", text: "That link is not a web address, so it was not opened." });
        break;
      }
      try { await vscode.env.openExternal(vscode.Uri.parse(url.toString())); } catch { /* no browser */ }
      break;
    }
    case "openSettingsJson": await vscode.commands.executeCommand("workbench.action.openSettings", "kairo"); break;
  }
}
