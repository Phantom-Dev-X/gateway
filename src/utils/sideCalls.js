/**
 * Background requests from Claude Desktop / Claude Code (not the agent itself): the Auto mode safety
 * check (a second model that must answer in an exact form, e.g. one word "yes"/"no"), chat titles,
 * short summaries. They must reach the model untouched: a "*[BUILD | OPUS -> …]*" label in front of
 * the answer, an added mode note or shortened instructions make the answer unreadable for Claude,
 * which then blocks the action ("auto mode's check had no usable answer"). They also need a fast
 * model: slow free reasoning models made the check time out.
 */

const SAFETY_MARKERS = /\b(auto[- ]?mode|classifier|security monitor|transcript|permission (check|review|request)|block(ed|ing)? (this|the) action|should (this|the) (action|tool call|command) be (blocked|allowed|permitted))\b/i;
/** Agent requests always carry tools; a background call with no tools asks for little output. */
const SMALL_OUTPUT = 512;
const GROUPS = ['HAIKU', 'SONNET', 'OPUS'];
/** Room for models that think before answering (a 1-token budget gives them an empty answer). */
export const SIDE_CALL_MIN_TOKENS = 1024;

function textOf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).join('\n');
  return '';
}

/** 'safety-check', 'background' or null (a normal agent / chat request). */
export function sideCallKind(body = {}) {
  const tools = Array.isArray(body.tools) ? body.tools.length : 0;
  const firstUser = (Array.isArray(body.messages) ? body.messages : []).find((m) => m?.role === 'user');
  const head = `${textOf(body.system)}\n${textOf(firstUser?.content)}`.slice(0, 6000);
  const forced = body.tool_choice && (body.tool_choice.type === 'tool' || body.tool_choice.type === 'any');
  if ((tools === 0 || forced) && SAFETY_MARKERS.test(textOf(body.system).slice(0, 6000))) return 'safety-check';
  if (tools === 0 && typeof body.max_tokens === 'number' && body.max_tokens <= SMALL_OUTPUT) return SAFETY_MARKERS.test(head) ? 'safety-check' : 'background';
  return null;
}

/** The group that answers the safety check: GATEWAY_SIDE_CALL_GROUP (HAIKU, SONNET or OPUS), default HAIKU. */
export function sideCallGroup() {
  const g = String(process.env.GATEWAY_SIDE_CALL_GROUP || '').trim().toUpperCase();
  return GROUPS.includes(g) ? g : 'HAIKU';
}

/** First characters of the instructions, for the console line that shows a side call was recognised. */
export function sideCallPreview(body = {}) {
  return textOf(body.system).replace(/\s+/g, ' ').trim().slice(0, 140);
}
