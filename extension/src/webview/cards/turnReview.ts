import type { TurnReviewView } from "../../shared/protocol";
import { SECOND_OPINION } from "./review";
import { el, esc } from "../core/dom";
import { append, conv } from "../chat/conversation";

/** Stored independently of chat replay, so a late result stays with the right chat and turn. */
export function showTurnReview(review: TurnReviewView) {
  // Second opinion is parked for now: the card is never drawn, whatever the host sends.
  if (!SECOND_OPINION) return;
  let card = Array.from(conv().querySelectorAll<HTMLElement>(".turn-review")).find((n) => n.dataset.turnId === review.turnId);
  if (!card) {
    card = el("section", "turn-review");
    card.dataset.turnId = review.turnId;
    const footer = Array.from(conv().querySelectorAll<HTMLElement>("[data-turn-footer]")).find((n) => n.dataset.turnFooter === review.turnId);
    if (footer) footer.insertAdjacentElement("afterend", card); else append(card);
  }
  const title = review.status === "running" ? "Reviewing completed turn…" : review.status === "error" ? "Second opinion unavailable" : review.verdict === "issues" ? "Second opinion: issues found" : review.verdict === "unclear" ? "Second opinion incomplete" : "Second opinion: no issues found in limited context";
  const issues = (review.issues || []).map((i) => `<li><strong>${esc(i.severity)}:</strong> ${esc(i.problem)}${i.evidence ? `<br>Reviewer evidence: ${esc(i.evidence)}` : "<br>Evidence not supplied; verify before acting."}${i.fix ? `<br>Suggested next step: ${esc(i.fix)}` : ""}</li>`).join("");
  card.innerHTML = `<div class="turn-review-title">${esc(title)}${review.model ? ` <span>· ${esc(review.model)}</span>` : ""}</div>` +
    (review.summary || review.error ? `<div>${esc(review.summary || review.error)}</div>` : "") +
    (issues ? `<ul>${issues}</ul>` : "") +
    `<div class="turn-review-note">Advisory only, based on limited context. It cannot prevent actions already run; approvals still apply before changes.</div>`;
}
