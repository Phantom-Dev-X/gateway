import { $, esc } from "../core/dom";
import { state } from "../core/state";
import { showView } from "../core/views";
import { modelLabel } from "../../shared/models";
import type { TurnUsage } from "../../shared/protocol";

/**
 * Token usage of the open chat, Roo-style: a compact header above the conversation (input ↑,
 * output ↓, cache, cost when known, context window bar) that expands into details, and a
 * Token usage view with the breakdown per request and per model. Numbers are what the provider
 * reported; responses without a usage report are estimated from their text and marked as such.
 */

export const fmt = (n: number | null | undefined) =>
  n === null || n === undefined ? "—" : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));
export const fmtCost = (usd: number) => usd === 0 ? "$0.00" : usd < 0.01 ? `$${usd.toFixed(4)}` : usd < 1 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;

let expanded = false;

function bar(used: number, total: number | null | undefined, cls = "") {
  if (!total) return "";
  const pct = Math.max(0, Math.min(100, (used / total) * 100));
  return `<div class="meter ${cls}"><i style="width:${pct.toFixed(1)}%" class="${pct >= 85 ? "hot" : pct >= 60 ? "warm" : ""}"></i></div>`;
}

/** Context fill: the prompt size of the latest model call against that model's window. */
function context() {
  const u = state.tokens;
  const used = state.lastUsage?.prompt ?? u.lastPrompt ?? 0;
  const windowSize = state.lastUsage?.contextWindow ?? u.contextWindow;
  return { used, windowSize, pct: windowSize ? Math.min(100, Math.round((used / windowSize) * 100)) : null };
}

/** The header above the conversation; hidden until the chat has used tokens. */
export function renderTaskHeader() {
  const head = $("#taskHead");
  const u = state.tokens;
  head.hidden = !u.total;
  if (!u.total) return;
  const ctx = context();
  const cache = (u.cacheRead || 0) + (u.cacheWrite || 0);
  const cost = u.cost !== undefined && u.costCalls ? fmtCost(u.cost) : "";
  const est = u.estimated && u.estimated >= u.total * 0.5 ? "≈" : "";
  head.classList.toggle("open", expanded);
  head.innerHTML =
    `<button class="taskhead-row" type="button" aria-expanded="${expanded}" title="Tokens used in this chat">` +
    `<span class="th-stat" title="Input tokens (sent to the model)">↑ ${est}${fmt(u.prompt)}</span>` +
    `<span class="th-stat" title="Output tokens (written by the model)">↓ ${est}${fmt(u.completion)}</span>` +
    (cache ? `<span class="th-stat dim" title="Cache reads ${(u.cacheRead || 0).toLocaleString()} · writes ${(u.cacheWrite || 0).toLocaleString()}">⟲ ${fmt(u.cacheRead || 0)}</span>` : "") +
    (ctx.windowSize ? `<span class="th-ctx" title="Context window: ${ctx.used.toLocaleString()} of ${ctx.windowSize.toLocaleString()} tokens">${bar(ctx.used, ctx.windowSize, "mini")}<span>${fmt(ctx.used)}/${fmt(ctx.windowSize)}</span></span>` : `<span class="th-ctx dim" title="Prompt size of the latest call">ctx ${fmt(ctx.used)}</span>`) +
    (cost ? `<span class="th-cost" title="API cost reported by the provider or computed from your prices">${cost}</span>` : "") +
    `<svg class="th-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button>` +
    (expanded ? details() : "");
}

function details() {
  const u = state.tokens;
  const ctx = context();
  const row = (k: string, v: string) => `<div class="th-line"><span>${esc(k)}</span><strong>${v}</strong></div>`;
  return `<div class="taskhead-details">` +
    row("Tokens", `↑ ${u.prompt.toLocaleString()} &nbsp;↓ ${u.completion.toLocaleString()}`) +
    (u.cacheRead || u.cacheWrite ? row("Cache", `read ${(u.cacheRead || 0).toLocaleString()} · write ${(u.cacheWrite || 0).toLocaleString()}`) : "") +
    row("API cost", u.cost !== undefined && u.costCalls ? `${fmtCost(u.cost)}${u.costCalls < u.requests ? ` <small>(${u.costCalls} of ${u.requests} calls priced)</small>` : ""}` : `<small>not reported</small>`) +
    (ctx.windowSize
      ? `<div class="th-line"><span>Context window</span><strong>${ctx.used.toLocaleString()} / ${ctx.windowSize.toLocaleString()} <small>(${ctx.pct}%)</small></strong></div>${bar(ctx.used, ctx.windowSize)}`
      : row("Context", `${ctx.used.toLocaleString()} tokens <small>(window not reported)</small>`)) +
    row("Model calls", `${u.requests}${u.estimated ? ` <small>· ≈${fmt(u.estimated)} estimated</small>` : ""}`) +
    `<button class="linkbtn" type="button" data-usage-details>Details by request and model →</button></div>`;
}

/** Footer usage of one request: "↑ 12k ↓ 340 · $0.002". */
export function turnUsageText(t?: TurnUsage): string {
  if (!t || !t.requests) return "";
  const est = t.estimated ? "≈" : "";
  return `↑ ${est}${fmt(t.prompt)} ↓ ${est}${fmt(t.completion)}${t.cost !== undefined ? ` · ${fmtCost(t.cost)}` : ""}`;
}

function stat(label: string, value: string, sub = "") {
  return `<div class="ustat"><small>${esc(label)}</small><strong>${value}</strong>${sub ? `<span>${sub}</span>` : ""}</div>`;
}

/** The Token usage view: this chat's totals, context window, per request and per model. */
export function renderUsageView() {
  const body = $("#usageBody");
  const u = state.tokens;
  if (!u.total) {
    body.innerHTML = `<div class="empty-state"><strong>No tokens used yet</strong>Usage appears here after Kairo answers in this chat.</div>`;
    return;
  }
  const ctx = context();
  const cost = u.cost !== undefined && u.costCalls ? fmtCost(u.cost) : "—";
  let html = `<div class="sectionlabel">This chat</div><div class="usage-card"><div class="ugrid">${stat("Input ↑", fmt(u.prompt))}${stat("Output ↓", fmt(u.completion))}${stat("Total", fmt(u.total))}</div>` +
    `<div class="ugrid second">${stat("Cache read", fmt(u.cacheRead || 0))}${stat("Cache write", fmt(u.cacheWrite || 0))}${stat("API cost", cost, u.costCalls && u.costCalls < u.requests ? `${u.costCalls}/${u.requests} calls priced` : "")}</div>` +
    `<div class="usage-model">${u.requests} model call${u.requests === 1 ? "" : "s"}${u.estimated ? ` · ≈${fmt(u.estimated)} estimated (the provider sent no usage report)` : ""}</div></div>`;
  html += `<div class="sectionlabel">Context window</div><div class="usage-card">` +
    (ctx.windowSize ? `<div class="usage-ctx"><span>Latest prompt</span><span>${ctx.used.toLocaleString()} / ${ctx.windowSize.toLocaleString()} (${ctx.pct}%)</span></div>${bar(ctx.used, ctx.windowSize)}` : `<div class="usage-ctx"><span>Latest prompt</span><span>${ctx.used.toLocaleString()} tokens · window not reported</span></div>`) +
    `<div class="usage-model">${esc(state.lastUsage?.model || u.lastModel || "")}</div></div>`;
  const turns = [...state.turns.values()].filter((t) => t.usage?.requests).sort((a, b) => b.n - a.n);
  if (turns.length) {
    html += `<div class="sectionlabel">By request</div>` + turns.slice(0, 40).map((t) =>
      `<div class="usage-row"><div><strong>#${t.n} ${esc((t.text || "Request").slice(0, 70))}</strong><small>${t.usage!.requests} call${t.usage!.requests === 1 ? "" : "s"}${t.usage!.cacheRead ? ` · cache ${fmt(t.usage!.cacheRead)}` : ""}</small></div><div class="usage-num">${esc(turnUsageText(t.usage))}</div></div>`).join("");
  }
  const models = Object.entries(u.byModel || {}).sort((a, b) => b[1].prompt + b[1].completion - (a[1].prompt + a[1].completion));
  if (models.length) {
    html += `<div class="sectionlabel">By model</div>` + models.map(([name, m]) =>
      `<div class="usage-row"><div><strong>${esc(/^[A-Z]+$/.test(name) ? modelLabel(name) : name)}</strong><small>${m.requests} call${m.requests === 1 ? "" : "s"}</small></div><div class="usage-num">↑ ${fmt(m.prompt)} ↓ ${fmt(m.completion)}${m.cost !== undefined ? ` · ${fmtCost(m.cost)}` : ""}</div></div>`).join("");
  }
  html += `<p class="reviewnote">Token counts come from the provider's usage report; responses without one are estimated from their length (marked ≈). Cost is shown when the provider reports it (e.g. OpenRouter) or when you set prices per model in <code>kairo.usage.prices</code>.</p>`;
  body.innerHTML = html;
}

export function openUsage() { renderUsageView(); showView("usageView"); }

export function initUsage() {
  $("#taskHead").addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("[data-usage-details]")) { openUsage(); return; }
    if (t.closest(".taskhead-row")) { expanded = !expanded; renderTaskHeader(); }
  });
}
