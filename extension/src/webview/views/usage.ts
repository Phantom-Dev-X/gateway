import { $, esc } from "../core/dom";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { modelLabel } from "../../shared/models";
import type { ToWebview } from "../../shared/protocol";

/** The ledger reports per-key usage as {total,…} and provider/tier sums as plain numbers. */
const used = (v: any): number => (typeof v === "number" ? v : Number(v?.total) || 0);

/**
 * Token usage: the last response (with how full the model's context is), this chat's total, and
 * what is left today per tier and per provider (summed over keys), from the gateway's ledger.
 */

const fmt = (n: number | null | undefined) => n === null || n === undefined ? "—" : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));

/** Composer label: chat total and context fill of the last request. */
export function renderUsageLabel() {
  const u = state.tokens;
  const label = $("#usageLabel");
  const last = state.lastUsage;
  label.hidden = !u.total;
  const ctx = last?.contextWindow ? Math.min(100, Math.round((last.prompt / last.contextWindow) * 100)) : null;
  label.textContent = u.total ? `${fmt(u.total)} tokens${ctx !== null ? ` · ${ctx}% context` : ""}` : "";
  label.classList.toggle("warn", ctx !== null && ctx >= 75);
  label.title = `This chat: input ${u.prompt.toLocaleString()} · output ${u.completion.toLocaleString()} · ${u.requests} model call${u.requests === 1 ? "" : "s"}${u.estimated ? ` (≈${u.estimated.toLocaleString()} estimated)` : ""}. Click for remaining quota.`;
}

function bar(used: number, total: number | null | undefined) {
  if (!total) return "";
  const pct = Math.max(0, Math.min(100, (used / total) * 100));
  return `<div class="meter"><i style="width:${pct.toFixed(1)}%" class="${pct >= 85 ? "hot" : pct >= 60 ? "warm" : ""}"></i></div>`;
}

function stat(label: string, value: string, sub = "") {
  return `<div class="ustat"><small>${esc(label)}</small><strong>${value}</strong>${sub ? `<span>${sub}</span>` : ""}</div>`;
}

export function renderUsageView(msg?: Extract<ToWebview, { type: "usageReport" }>) {
  const body = $("#usageBody");
  const last = state.lastUsage;
  const chat = msg?.chat || state.tokens;
  let html = `<div class="sectionlabel">Last response</div>`;
  if (last) {
    html += `<div class="usage-card"><div class="ugrid">${stat("Input", fmt(last.prompt))}${stat("Output", fmt(last.completion))}${stat("Total", fmt(last.total), last.estimated ? "estimated" : "")}</div>` +
      `<div class="usage-model">${esc(last.group ? modelLabel(last.group) : "")}${last.model ? ` · ${esc(last.model)}` : ""}</div>` +
      (last.contextWindow ? `<div class="usage-ctx"><span>Context used</span><span>${fmt(last.prompt)} / ${fmt(last.contextWindow)}</span></div>${bar(last.prompt, last.contextWindow)}` : `<div class="usage-ctx"><span>Context window not reported by the gateway</span></div>`) + `</div>`;
  } else html += `<div class="empty-state"><strong>No responses yet</strong>Usage appears after Kairo answers.</div>`;
  html += `<div class="sectionlabel">This chat</div><div class="usage-card"><div class="ugrid">${stat("Input", fmt(chat.prompt))}${stat("Output", fmt(chat.completion))}${stat("Total", fmt(chat.total))}</div><div class="usage-model">${chat.requests} model call${chat.requests === 1 ? "" : "s"}${chat.estimated ? ` · ≈${fmt(chat.estimated)} estimated (provider did not report)` : ""}</div></div>`;

  const report: any = msg?.report;
  if (!msg) html += `<div class="sectionlabel">Remaining today</div><div class="empty-state"><strong>Loading…</strong></div>`;
  else if (!report) html += `<div class="sectionlabel">Remaining today</div><div class="empty-state"><strong>Not available</strong>The gateway at ${esc(msg.gatewayUrl)} did not answer /api/usage. Update and restart the gateway.</div>`;
  else {
    html += `<div class="sectionlabel">Remaining today · by tier</div>`;
    html += (report.tiers || []).map((t: any) => `<div class="usage-row"><div><strong>${esc(modelLabel(t.group))}</strong><small>${t.providersCounted}/${t.providersTotal} providers with a known limit · used ${fmt(used(t.usedToday))}</small></div><div class="usage-num">${t.remainingToday === null ? "unknown" : fmt(t.remainingToday)}</div></div>`).join("") || `<div class="empty-state">No tiers configured.</div>`;
    html += `<div class="sectionlabel">By provider · summed over keys</div>`;
    html += (report.providers || []).filter((p: any) => p.totals.keysTotal || used(p.totals.usedToday)).map((p: any) => {
      const t = p.totals;
      const limit = t.remainingToday !== null ? t.remainingToday + used(t.usedToday) : null;
      const pmv = typeof t.perMinute === "number" ? { remaining: t.perMinute, limit: null } : t.perMinute;
      const pm = pmv && pmv.remaining != null ? ` · ${fmt(pmv.remaining)}${pmv.limit != null ? `/${fmt(pmv.limit)}` : ""} per min` : "";
      const src = t.source === "reported" ? "reported by provider" : t.source === "budget" ? "from your daily budget" : t.source === "mixed" ? "reported + budget" : "no limit known";
      return `<details class="usage-provider"><summary><div><strong>${esc(p.name)}</strong><small>${t.keysCounted}/${t.keysTotal} keys · used ${fmt(used(t.usedToday))} · ${t.requestsToday} req${pm} · ${src}</small></div><div class="usage-num">${t.remainingToday === null ? "?" : fmt(t.remainingToday)}</div></summary>${bar(used(t.usedToday), limit)}` +
        (p.keys || []).map((k: any) => `<div class="usage-key"><span>${esc(k.label || k.keyId)}${k.status !== "active" ? ` (${esc(k.status)})` : ""}</span><span>${k.remainingToday === null ? "?" : fmt(k.remainingToday)} left · used ${fmt(used(k.usedToday))}</span></div>`).join("") + `</details>`;
    }).join("");
    html += `<p class="reviewnote">Remaining = provider-reported daily limits where available, otherwise the daily budget you set in the gateway (PUT /api/usage/budgets/:provider). Several keys on the same provider account usually share one quota, so the sum can overstate what is left. Updated ${esc(new Date(report.updatedAt || Date.now()).toLocaleTimeString())}.</p>`;
  }
  body.innerHTML = html;
}

export function initUsage() {
  $("#usageRefreshBtn").addEventListener("click", () => { renderUsageView(); send({ type: "getUsage" }); });
}
