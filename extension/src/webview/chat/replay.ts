import type { UiHistEntry } from "../../shared/protocol";
import { addAssistantStatic, addError, addNote, addNotesStatic, addToolStatic, addUser, dateDivider } from "./conversation";
import { addQuestionStatic } from "../cards/question";
import { addTerminalStatic } from "../cards/terminal";
import { addDraftStatic, addPlanStatic } from "../cards/plan";
import { addCarryover, addRestoreNote, addTurnFooter } from "./messageActions";

/** Re-render a saved transcript (nothing is re-recorded). Add a case here for each new entry kind. */
export function replay(entries: UiHistEntry[], title = "EARLIER") {
  if (entries.length) dateDivider(title);
  for (const e of entries) {
    switch (e.kind) {
      case "user": addUser(e.text, e.attachments || [], false, e.turnId); break;
      case "turnEnd": addTurnFooter(e.turnId, e.files, false); break;
      case "restore": addRestoreNote(e.text, e.undoCp, false); break;
      case "carryover": addCarryover(e.title, e.summary); break;
      case "assistant": addAssistantStatic(e.text, e.model || "", false); break;
      case "thinking": addNotesStatic(e.text, e.seconds); break;
      case "tool": addToolStatic(e.name, e.ok, e.args); break;
      case "note": addNote(e.text, false); break;
      case "error": addError(e.text, false); break;
      case "question": addQuestionStatic(e.question, e.answer); break;
      case "terminal": addTerminalStatic(e.command, e.output, e.exitCode, e.status, e.reason); break;
      case "plan": addPlanStatic(e, e.status, e.feedback); break;
      case "draft": addDraftStatic(e.draft, e.finalized); break;
    }
  }
}
