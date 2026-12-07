import { $, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { send } from "../core/vscode";
import { append, bumpThinking } from "../chat/conversation";
import { describeTool } from "../chat/toolLabels";
import type { ApprovalKind } from "../../shared/protocol";

const open = new Map<string, HTMLElement>();

function card(title: string, icon: string, desc: string, detail?: string) {
  const c = el("div", "interaction-card approval");
  c.innerHTML = `<div class="interaction-head">${icon}<span>${esc(title)}</span><span class="approval-state">NEEDS APPROVAL</span></div><div class="interaction-body"><p class="interaction-desc">${esc(desc)}</p>${detail ? `<div class="args-preview">${esc(detail)}</div>` : ""}<div class="approval-actions"></div></div>`;
  return c;
}

function wire(callId: string, c: HTMLElement, allowLabel: string) {
  const actions = $(".approval-actions", c);
  const yes = el("button", "btn primary small", esc(allowLabel));
  const no = el("button", "btn danger small", "Deny");
  const finish = (approved: boolean) => {
    open.delete(callId);
    const st = $(".approval-state", c) as HTMLElement;
    st.textContent = approved ? "APPROVED" : "DENIED";
    st.style.color = approved ? "var(--green)" : "var(--red)";
    actions.innerHTML = `<span class="answer-sent"${approved ? "" : ' style="color:#f3b3ba"'}>${approved ? "Approved." : "Denied — Kairo will continue without it."}</span>`;
    send({ type: "approve", callId, approved });
    bumpThinking("Continuing");
  };
  yes.addEventListener("click", () => finish(true));
  no.addEventListener("click", () => finish(false));
  actions.append(yes, no);
  open.set(callId, c);
  append(c, true);
}

/** Reads (when auto-approve reads is off), screenshot fetches and file edits. */
export function addApprovalCard(callId: string, kind: ApprovalKind, name: string, args: string, path?: string) {
  if (kind === "file" || kind === "planFile") {
    const verb = name === "write_file" ? "create or overwrite" : name === "save_image" ? "save an image to" : "edit";
    const desc = kind === "planFile"
      ? `This file is not in the approved plan. Kairo wants to ${verb} it too.`
      : `Kairo wants to ${verb} this file. Allowing it covers more edits to this file in this request.`;
    wire(callId, card(kind === "planFile" ? "Also edit this file?" : "File edit", ICON.edit, desc, path || describeTool(name, args).detail || undefined), "Allow");
    return;
  }
  const d = describeTool(name, args);
  const title = kind === "read" ? "File access request" : name === "fetch_url" ? "Page screenshot request" : "Action approval";
  const desc = kind === "read" ? `Kairo wants to ${d.label.charAt(0).toLowerCase()}${d.label.slice(1)}.` : name === "fetch_url" ? "Kairo wants to screenshot this whole page and send the sections to your image models (dashboard order) for a description." : `Kairo wants to run ${name}.`;
  wire(callId, card(title, kind === "read" ? ICON.read : ICON.eye, desc, d.detail || undefined), kind === "read" ? "Allow" : "Approve");
}

export function addImageApprovalCard(callId: string, filename: string, provider: string, reason: string, question: string) {
  wire(callId, card("Image re-inspection", ICON.eye, `Send ${filename} to ${provider} again for a closer look?`, `Question: ${question}\nWhy: ${reason}`), "Send image");
}

export function closeOpenApprovals() {
  for (const c of open.values()) {
    const st = $(".approval-state", c) as HTMLElement;
    st.textContent = "STOPPED";
    $(".approval-actions", c).innerHTML = "";
  }
  open.clear();
}
