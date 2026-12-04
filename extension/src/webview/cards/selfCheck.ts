import type { SelfCheckView } from "../../shared/protocol";
import { $, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { record } from "../core/state";
import { append } from "../chat/conversation";

/**
 * Plan check: after a request that followed a plan, Kairo compares the recorded changes with the
 * plan's files. A clean result is one quiet line; mismatches open the card and Kairo follows up.
 */
export function addSelfCheck(c: SelfCheckView, doRecord = true) {
  const card = el("section", `approach-card selfcheck ${c.ok ? "done collapsed" : "warn"}`);
  const title = c.ok
    ? `Plan check: all ${c.planned.length} planned file${c.planned.length === 1 ? "" : "s"} changed, nothing else`
    : `Plan check: ${[c.missing.length ? `${c.missing.length} planned not changed` : "", c.unexpected.length ? `${c.unexpected.length} outside the plan` : ""].filter(Boolean).join(" · ")}`;
  const list = (label: string, files: string[], cls: string) => files.length
    ? `<div class="sc-group ${cls}"><div class="sc-label">${esc(label)}</div>${files.map((f) => `<button class="fileref sc-file" data-file="${esc(f)}">${esc(f)}</button>`).join("")}</div>` : "";
  card.innerHTML =
    `<button class="approach-head" type="button"><span class="approach-spark">${c.ok ? ICON.check : ICON.eye}</span><span class="approach-title">${esc(title)}</span><span class="approach-state">${c.ok ? "OK" : "CHECKING"}</span><span aria-hidden="true">⌄</span></button>` +
    `<div class="approach-body">` +
    list("Changed as planned", c.changed, "ok") +
    list("Planned but not changed", c.missing, "miss") +
    list("Changed outside the plan", c.unexpected, "extra") +
    list("Edited by you meanwhile (kept)", c.yours, "yours") +
    (c.ok ? "" : `<div class="sc-note">${doRecord ? "Kairo is following up on these now." : "Kairo was asked to resolve these."}</div>`) +
    `</div>`;
  $(".approach-head", card).addEventListener("click", () => card.classList.toggle("collapsed"));
  append(card);
  if (doRecord) record({ kind: "selfCheck", check: c });
}
