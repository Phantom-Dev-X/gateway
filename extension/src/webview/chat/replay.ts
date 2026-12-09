import type { UiHistEntry } from "../../shared/protocol";
import { addAssistantStatic, addError, addNote, addNotesStatic, addPageImagesStatic, addResume, addToolStatic, addUser, dateDivider } from "./conversation";
import { addSelfCheck } from "../cards/selfCheck";
import { addQuestionStatic } from "../cards/question";
import { addTerminalStatic } from "../cards/terminal";
import { addDraftStatic, addPlanStatic } from "../cards/plan";
import { addCarryover, addRestoreNote, addTurnFooter } from "./messageActions";
import { splitThinking } from "../../gateway/reasoning";

/** Re-render a saved transcript (nothing is re-recorded). Add a case here for each new entry kind. */
export function replay(entries: UiHistEntry[], title = "EARLIER") {
  if (entries.length) dateDivider(title);
  // Continue is only offered on the newest failed/stopped request.
  let lastStart = -1;
  entries.forEach((e, i) => { if (e.kind === "user" || e.kind === "resume") lastStart = i; });
  const lastResumable = entries.reduce((acc, e, i) => (e.kind === "error" && e.resumable ? i : acc), -1);
  // One notes card per request: older chats saved one "thinking" entry per reasoning segment.
  let turnNotes: HTMLElement | null = null;
  entries.forEach((e, i) => {
    if (e.kind === "user" || e.kind === "resume" || e.kind === "turnEnd") turnNotes = null;
    switch (e.kind) {
      case "user": addUser(e.text, e.attachments || [], false, e.turnId); break;
      case "turnEnd": addTurnFooter(e.turnId, e.files, false, e.usage); break;
      case "resume": addResume(e.text, e.turnId, false); break;
      case "selfCheck": addSelfCheck(e.check, false); break;
      case "restore": addRestoreNote(e.text, e.undoCp, false); break;
      case "carryover": addCarryover(e.title, e.summary); break;
      case "assistant": {
        // Answers saved before 0.16.2 may still contain a raw thinking block: show it as notes.
        const parts = /think|thought/i.test(e.text) ? splitThinking(e.text) : { text: e.text, thinking: "" };
        if (parts.thinking.trim()) turnNotes = addNotesStatic(parts.thinking, undefined, turnNotes);
        addAssistantStatic(parts.text.trim() || e.text, e.model || "", false, e.route || "");
        break;
      }
      case "thinking": turnNotes = addNotesStatic(e.text, e.seconds, turnNotes); break;
      case "tool": addToolStatic(e.name, e.ok, e.args, e.note, e.summary); break;
      case "images": addPageImagesStatic(e.title || "", Array.isArray(e.ids) ? e.ids : [], Array.isArray(e.captions) ? e.captions : []); break;
      case "note": addNote(e.text, false); break;
      case "error": addError(e.text, false, !!e.resumable, { stopped: e.stopped, active: i === lastResumable && i > lastStart }); break;
      case "question": addQuestionStatic(e.question, e.answer, e.note); break;
      case "terminal": addTerminalStatic(e.command, e.output, e.exitCode, e.status, e.reason, e.feedback, e.note); break;
      case "plan": addPlanStatic(e, e.status, e.feedback); break;
      case "draft": addDraftStatic(e.draft, e.finalized); break;
    }
  });
}
